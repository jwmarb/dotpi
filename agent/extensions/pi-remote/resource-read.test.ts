/**
 * Task 6 (k25 / remote-resource-view): model reads and extension scans
 * route through the virtual remote-resource view — never local project A.
 *
 * The resolver (`resolveRemoteReadPath`) is exercised against a fake
 * `RemoteOps` over an in-memory POSIX tree (host B), with a committed
 * snapshot stub supplying discovered skill baseDirs. Local A is a real
 * temp tree with marker files that must never be read: every fake-ops call
 * is recorded and asserted to stay on B paths.
 *
 * Run from the repo root:
 *   TMPDIR=$HOME/.cache/remote-resource-view-task6/tmp \
 *   PI_CODING_AGENT_DIR="$PWD/agent" \
 *   bun test agent/extensions/pi-remote/resource-read.test.ts
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { setEnv, resetEnvForTesting } from "../lib/remote-env.js";
import { setTunnelDepsForTesting } from "../lib/remote-tunnel.js";
import {
	clearRemoteResourceProvider,
	makeRemoteResourceSnapshotKey,
	registerRemoteResourceProvider,
	type RemoteResourceProvider,
	type RemoteResourceSkill,
	type RemoteResourceSnapshot,
} from "../lib/remote-resource-view.js";
import { enforcementRoots, hasProjectEnforcementFiles } from "../lib/enforcements.js";
import { projectRoots, resourceRoots } from "../lib/project-layer.js";
import { fileSnap } from "../pi-better-edit/src/file-content/loader.js";
import { regRead } from "../pi-better-edit/src/read.js";
import { resolveRemoteReadPath, setRemoteOps } from "../pi-better-edit/src/remote-ops.js";
import { createAstSpanProvider } from "../pi-better-edit/src/read-expansion/ast-provider.js";
import { primeGrammarForTests, type GrammarManifest } from "../pi-better-edit/src/read-expansion/grammar-cache.js";
import type { RemoteOps } from "../lib/remote-protocol.js";
import subagentHerdrFactory from "../subagent-herdr/index.js";

const LIVE_CWD = "/srv/b";
const HOME = "/srv";
const PNG_BYTES = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64");

function codedError(message: string, code: string): Error & { code: string } {
	const err = new Error(message) as Error & { code: string };
	err.code = code;
	return err;
}
/** Undo the single-quote shell quoting `shellQuote` produces (`'` -> `'\''`). */
function unquoteShellSingle(input: string): string {
	let out = "";
	let i = 0;
	while (i < input.length) {
		const ch = input[i]!;
		if (ch === "'") {
			i += 1;
			while (i < input.length && input[i] !== "'") {
				out += input[i]!;
				i += 1;
			}
			i += 1; // closing quote
		} else if (ch === "\\" && input[i + 1] === "'") {
			out += "'";
			i += 2;
		} else {
			out += ch;
			i += 1;
		}
	}
	return out;
}
/** In-memory POSIX tree behind a fake `RemoteOps`: stat/exec(realpath)/readFile only. */
class FakeRemote {
	readonly files = new Map<string, Buffer>();
	readonly dirs = new Set<string>(["/", "/srv", "/srv/b", "/home", "/home/u"]);
	readonly links = new Map<string, string>();
	readonly calls: string[] = [];

	file(p: string, content: string | Buffer): this {
		this.files.set(p, Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8"));
		let dir = p.slice(0, p.lastIndexOf("/")) || "/";
		while (dir && !this.dirs.has(dir)) {
			this.dirs.add(dir);
			dir = dir.slice(0, dir.lastIndexOf("/")) || "/";
		}
		return this;
	}

	symlink(p: string, target: string): this {
		this.links.set(p, target);
		return this;
	}

	/** Follow symlink prefixes until a non-link path remains. */
	follow(p: string): string {
		let cur = p;
		for (let guard = 0; guard < 40; guard++) {
			const segs = cur.split("/").filter((s) => s !== "" && s !== ".");
			let prefix = "";
			let followed = false;
			for (let i = 0; i < segs.length; i++) {
				prefix += `/${segs[i]}`;
				const target = this.links.get(prefix);
				if (target !== undefined) {
					const base = target.startsWith("/") ? "" : prefix.slice(0, prefix.lastIndexOf("/"));
					const rest = segs.slice(i + 1).join("/");
					cur = (rest ? `${base}/${target}/${rest}` : `${base}/${target}`).replace(/\/{2,}/g, "/");
					followed = true;
					break;
				}
			}
			if (!followed) return cur;
		}
		throw codedError(`symlink loop: ${p}`, "ELOOP");
	}

	exists(p: string): boolean {
		const resolved = this.follow(p);
		return this.files.has(resolved) || this.dirs.has(resolved);
	}

	ops(): RemoteOps {
		const self = this;
		return {
			host: "devbox",
			async exec(req) {
				self.calls.push(`exec:${req.command}`);
				if (req.command === `printf '%s' "$HOME"`) {
					req.onData(Buffer.from(HOME));
					return { exitCode: 0, signal: null, timedOut: false, aborted: false, pid: 1, stdoutBytes: HOME.length };
				}
				if (req.command.startsWith("realpath -- ")) {
					const target = unquoteShellSingle(req.command.slice("realpath -- ".length).trim());
					const canonical = self.exists(target) ? self.follow(target) : undefined;
					if (canonical === undefined) {
						return { exitCode: 1, signal: null, timedOut: false, aborted: false, pid: 1, stdoutBytes: 0 };
					}
					req.onData(Buffer.from(`${canonical}\n`));
					return { exitCode: 0, signal: null, timedOut: false, aborted: false, pid: 1, stdoutBytes: canonical.length + 1 };
				}
				return { exitCode: 1, signal: null, timedOut: false, aborted: false, pid: 1, stdoutBytes: 0 };
			},
			async readFile(p) {
				self.calls.push(`readFile:${p}`);
				const resolved = self.follow(p);
				const data = self.files.get(resolved);
				if (data === undefined) throw codedError(`not_found: ${p}`, "not_found");
				return Buffer.from(data);
			},
			async access(p) {
				self.calls.push(`access:${p}`);
				if (!self.exists(p)) throw codedError(`not_found: ${p}`, "not_found");
			},
			async writeFile() {
				throw new Error("fake ops: writeFile must not be called");
			},
			async mkdir() {
				throw new Error("fake ops: mkdir must not be called");
			},
			async detectImageMimeType(p) {
				self.calls.push(`detectImageMimeType:${p}`);
				const data = self.files.get(self.follow(p));
				return data?.subarray(0, 4).equals(PNG_BYTES.subarray(0, 4)) ? "image/png" : null;
			},
			async stat(p) {
				self.calls.push(`stat:${p}`);
				if (!self.exists(p)) throw codedError(`not_found: ${p}`, "not_found");
				const resolved = self.follow(p);
				const data = self.files.get(resolved);
				return {
					ino: resolved === "/srv/b/stat-target.txt" ? 42 : 1,
					size: data?.length ?? 0,
					mtimeMs: 111,
					ctimeMs: 222,
					isDir: self.dirs.has(resolved),
				};
			},
			async isDirectory(p) {
				return self.exists(p) && self.dirs.has(self.follow(p));
			},
			async glob() {
				throw new Error("fake ops: glob must not be called");
			},
			async grep() {
				throw new Error("fake ops: grep must not be called");
			},
			async find() {
				throw new Error("fake ops: find must not be called");
			},
			async readdir() {
				throw new Error("fake ops: readdir must not be called");
			},
			async cwd() {
				return LIVE_CWD;
			},
			async setCwd() {
				throw new Error("fake ops: setCwd must not be called");
			},
			async ping() {
				return undefined;
			},
		} as RemoteOps;
	}
}

function skill(name: string, filePath: string): RemoteResourceSkill {
	return {
		name,
		description: `${name} skill.`,
		filePath,
		baseDir: filePath.slice(0, filePath.lastIndexOf("/")),
		sourceInfo: { source: "local", scope: "project", origin: "top-level" },
		disableModelInvocation: false,
	};
}

function baseSnapshot(): RemoteResourceSnapshot {
	return {
		key: makeRemoteResourceSnapshotKey("remote", "devbox", LIVE_CWD),
		cwd: LIVE_CWD,
		skills: [
			skill("alpha", "/srv/b/.pi/skills/alpha/SKILL.md"),
			skill("beta", "/srv/b/.pi/skills/beta/SKILL.md"),
			// Global-local skill: a local-A path, never a remote candidate.
			skill("global", "/home/joe/.pi/agent/skills/global/SKILL.md"),
		],
		contextFiles: [],
		skillContents: new Map(),
		diagnostics: [],
		projectResourcesPresent: true,
		remoteAllowedRoots: [LIVE_CWD, "/srv/b/.pi/skills"],
		remoteAllowedFiles: [],
	};
}

function providerFor(snapshot: RemoteResourceSnapshot): RemoteResourceProvider {
	const provider: RemoteResourceProvider = {
		prepare: async () => snapshot,
		current: () => snapshot,
		commit: () => undefined,
		invalidate: () => undefined,
		skillContent: () => undefined,
		isRemoteRequested: () => true,
		currentCwd: () => LIVE_CWD,
		allowLocalResource: () => false,
		registerGlobalResourceRoot: () => undefined,
	};
	return provider;
}

function snapshotStub(): RemoteResourceProvider {
	return providerFor(baseSnapshot());
}

interface Harness {
	root: string;
	agentDir: string;
	project: string;
	fake: FakeRemote;
}

let current: Harness | undefined;
let savedEnv: Record<string, string | undefined> | undefined;

function isolate(): Harness {
	savedEnv = {
		PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
		PI_REMOTE_ENV: process.env.PI_REMOTE_ENV,
		PI_REMOTE_CWD: process.env.PI_REMOTE_CWD,
		PI_SUBAGENT_RUN_ID: process.env.PI_SUBAGENT_RUN_ID,
	};
	const root = mkdtempSync(join(tmpdir(), "resource-read-"));
	const agentDir = join(root, "agent");
	const project = join(root, "proj");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(project, { recursive: true });
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ remoteAgent: ["user@devbox"] }));
	// Local-A markers that must never be read in remote mode.
	writeFileSync(join(project, "README.md"), "A_README");
	mkdirSync(join(project, ".pi", "agents"), { recursive: true });
	writeFileSync(join(project, ".pi", "agents", "x.md"), "---\nname: x\n---\n");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	delete process.env.PI_REMOTE_ENV;
	delete process.env.PI_REMOTE_CWD;
	delete process.env.PI_SUBAGENT_RUN_ID;
	setTunnelDepsForTesting({ cwd: project });
	setEnv("devbox");
	const fake = new FakeRemote()
		.file("/srv/b/README.md", "B_README")
		.file("/srv/b/.pi/skills/alpha/SKILL.md", "B_ALPHA_SKILL")
		.file("/srv/b/.pi/skills/alpha/references/unique.md", "B_UNIQUE")
		.file("/srv/b/.pi/skills/alpha/references/shared.md", "A_SHARED")
		.file("/srv/b/.pi/skills/beta/SKILL.md", "B_BETA_SKILL")
		.file("/srv/b/.pi/skills/beta/references/shared.md", "B_SHARED")
		.file("/srv/b/pic.png", PNG_BYTES)
		.file("/srv/b/stat-target.txt", "stat")
		.file("/srv/b/notes.md", "# B heading\n\nB body\n")
		.file("/srv/b/o'clock.md", "B_QUOTE")
		.file("/home/joe/.pi/agent/skills/global/only-global.md", "GLOBAL_ONLY")
		.file("/srv/above.md", "B_ABOVE_CWD")
		.file("/etc/passwd", "root:x:0:0:root:/root:/bin/sh")
		.symlink("/srv/b/escape.md", "/etc/passwd")
		.symlink("/srv/b/alias.md", ".pi/skills/alpha/SKILL.md");
	setRemoteOps(fake.ops());
	registerRemoteResourceProvider(snapshotStub());
	current = { root, agentDir, project, fake };
	return current;
}

afterEach(() => {
	setRemoteOps(undefined);
	clearRemoteResourceProvider();
	setTunnelDepsForTesting(undefined);
	resetEnvForTesting();
	if (savedEnv) {
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
	if (current) rmSync(current.root, { recursive: true, force: true });
	current = undefined;
});

describe("resolveRemoteReadPath", () => {
	test("absolute B SKILL.md resolves to itself with zero local reads", async () => {
		const { fake } = isolate();
		const got = await resolveRemoteReadPath("/srv/b/.pi/skills/alpha/SKILL.md", LIVE_CWD, "devbox");
		expect(got).toBe("/srv/b/.pi/skills/alpha/SKILL.md");
		expect(fake.calls.filter((c) => c.startsWith("readFile:"))).toEqual([]);
		expect(fake.calls.some((c) => c.includes("proj"))).toBe(false);
	});

	test("relative file resolves under the live cwd, not local A", async () => {
		const { fake } = isolate();
		const got = await resolveRemoteReadPath("README.md", LIVE_CWD, "devbox");
		expect(got).toBe("/srv/b/README.md");
		expect(fake.calls.filter((c) => c.includes("proj"))).toEqual([]);
	});

	test("relative skill reference resolves via exactly one discovered skill baseDir", async () => {
		const { fake } = isolate();
		const got = await resolveRemoteReadPath("references/unique.md", LIVE_CWD, "devbox");
		expect(got).toBe("/srv/b/.pi/skills/alpha/references/unique.md");
		expect(fake.calls.filter((c) => c.startsWith("readFile:"))).toEqual([]);
	});

	test("a reference present in two skill baseDirs is ambiguous and fails", async () => {
		isolate();
		await expect(resolveRemoteReadPath("references/shared.md", LIVE_CWD, "devbox")).rejects.toThrow(/ambiguous/i);
	});

	test("a file unique to the global-local skill is not found, never a remote candidate", async () => {
		isolate();
		// `only-global.md` exists only under the global-local skill's baseDir
		// in the fake tree; a remote candidate would resolve it, so this
		// must be a plain not-found, not ambiguous and not a hit.
		await expect(resolveRemoteReadPath("only-global.md", LIVE_CWD, "devbox")).rejects.toThrow(/not found/i);
		let message = "";
		try {
			await resolveRemoteReadPath("only-global.md", LIVE_CWD, "devbox");
		} catch (err) {
			message = err instanceof Error ? err.message : String(err);
		}
		expect(message).toMatch(/not found/i);
		expect(message).not.toMatch(/ambiguous/i);
	});

	test("a wrong-host committed snapshot contributes no skill candidates", async () => {
		isolate();
		const wrongHost = { ...baseSnapshot(), key: makeRemoteResourceSnapshotKey("remote", "otherhost", LIVE_CWD) };
		registerRemoteResourceProvider(providerFor(wrongHost));
		// Skill-only reference: with the foreign snapshot rejected, the
		// resolver has no baseDirs and must fail closed.
		await expect(resolveRemoteReadPath("references/unique.md", LIVE_CWD, "devbox")).rejects.toThrow(/not found/i);
		// Live-cwd resolution is independent of the snapshot and still works.
		expect(await resolveRemoteReadPath("README.md", LIVE_CWD, "devbox")).toBe("/srv/b/README.md");
	});

	test("a stale-cwd committed snapshot contributes no skill candidates", async () => {
		isolate();
		const stale = { ...baseSnapshot(), cwd: "/srv/stale", key: makeRemoteResourceSnapshotKey("remote", "devbox", "/srv/stale") };
		registerRemoteResourceProvider(providerFor(stale));
		await expect(resolveRemoteReadPath("references/unique.md", LIVE_CWD, "devbox")).rejects.toThrow(/not found/i);
	});

	test("an error committed snapshot contributes no skill candidates", async () => {
		isolate();
		const failed = { ...baseSnapshot(), error: "boom" };
		registerRemoteResourceProvider(providerFor(failed));
		await expect(resolveRemoteReadPath("references/unique.md", LIVE_CWD, "devbox")).rejects.toThrow(/not found/i);
	});

	test("a missing committed snapshot contributes no skill candidates", async () => {
		isolate();
		clearRemoteResourceProvider();
		await expect(resolveRemoteReadPath("references/unique.md", LIVE_CWD, "devbox")).rejects.toThrow(/not found/i);
	});

	test("a quote-containing path round-trips through remote realpath", async () => {
		isolate();
		expect(await resolveRemoteReadPath("o'clock.md", LIVE_CWD, "devbox")).toBe("/srv/b/o'clock.md");
		expect(await resolveRemoteReadPath("/srv/b/o'clock.md", LIVE_CWD, "devbox")).toBe("/srv/b/o'clock.md");
	});

	test("@~/ and ~/ expand against the remote home, then must land inside the allowed roots", async () => {
		isolate();
		expect(await resolveRemoteReadPath("@~/b/notes.md", LIVE_CWD, "devbox")).toBe("/srv/b/notes.md");
		expect(await resolveRemoteReadPath("~/b/notes.md", LIVE_CWD, "devbox")).toBe("/srv/b/notes.md");
		// Expanded but above the live cwd: fail closed, no home fallback.
		await expect(resolveRemoteReadPath("@~/above.md", LIVE_CWD, "devbox")).rejects.toThrow(/outside|escapes|not found/i);
	});

	test("a symlink escaping the allowed roots fails", async () => {
		isolate();
		await expect(resolveRemoteReadPath("escape.md", LIVE_CWD, "devbox")).rejects.toThrow(/escapes/i);
	});

	test("a symlink inside the allowed roots canonicalizes to its target", async () => {
		isolate();
		expect(await resolveRemoteReadPath("alias.md", LIVE_CWD, "devbox")).toBe("/srv/b/.pi/skills/alpha/SKILL.md");
	});

	test("a missing file fails closed", async () => {
		isolate();
		await expect(resolveRemoteReadPath("nope/missing.md", LIVE_CWD, "devbox")).rejects.toThrow(/not found/i);
	});
});

describe("fileSnap remote stat", () => {
	test("fileSnap stats through remote ops and never touches the local fs for the path", async () => {
		const { fake } = isolate();
		const snap = await fileSnap("/srv/b/stat-target.txt");
		expect(fake.calls).toContain("stat:/srv/b/stat-target.txt");
		expect(snap.ino).toBe(42);
		expect(snap.mtimeMs).toBe(111);
		expect(snap.ctimeMs).toBe(222);
		expect(snap.size).toBe(4);
		expect(snap.snapshotId).toContain("/srv/b/stat-target.txt|42|111|222|4");
	});
});
describe("regRead remote text", () => {
	function captureRead(options?: unknown): Map<string, { execute: (...args: never[]) => Promise<unknown> }> {
		const tools = new Map<string, { execute: (...args: never[]) => Promise<unknown> }>();
		regRead(
			{
				on: () => undefined,
				registerTool: (tool: { name: string; execute: (...args: never[]) => Promise<unknown> }) => {
					tools.set(tool.name, tool);
				},
			} as never,
			options as never,
		);
		return tools;
	}

	test("remote text read through regRead returns B bytes and never the local A marker", async () => {
		const { project, fake } = isolate();
		const tools = captureRead();
		const tool = tools.get("read")!;
		const result = (await tool.execute("call-1", { file: "README.md", mode: "verbatim" } as never, undefined as never, undefined as never, { cwd: project } as never)) as {
			content: Array<{ type: string; text?: string }>;
		};
		const text = result.content.map((block) => block.text ?? "").join("\n");
		expect(text).toContain("B_README");
		expect(text).not.toContain("A_README");
		expect(fake.calls).toContain("readFile:/srv/b/README.md");
	});

	test("remote selection-range note is skipped: span provider is not consulted", async () => {
		const { project, fake } = isolate();
		const calls: string[] = [];
		const stubProvider = {
			enclosingChain: async (file: string) => {
				calls.push(file);
				return { spans: [{ start: 1, end: 3, kind: "section", name: "A marker", source: "md" as const }] };
			},
		};
		const tools = captureRead({ spanProvider: stubProvider } as never);
		const tool = tools.get("read")!;
		const result = (await tool.execute("call-1", { file: "notes.md", mode: "verbatim", windows: [{ offset: 1, limit: 1 }] } as never, undefined as never, undefined as never, { cwd: project } as never)) as {
			content: Array<{ type: string; text?: string }>;
		};
		const text = result.content.map((block) => block.text ?? "").join("\n");
		expect(text).toContain("B heading");
		expect(text).not.toContain("A marker");
		expect(calls).toEqual([]);
		expect(fake.calls).toContain("readFile:/srv/b/notes.md");
	});

	test("AST outline reads remote bytes through RemoteOps, never local A", async () => {
		const { root, fake } = isolate();
		const codePath = join(root, "code.ts");
		writeFileSync(codePath, "export function fromLocal() {}\n", "utf-8");
		fake.file(codePath, "export function fromRemote() {}\n");
		const bytes = new Uint8Array([1, 2, 3, 4]);
		const manifest: GrammarManifest = {
			typescript: {
				language: "typescript",
				version: "test",
				url: "https://example.invalid/tree-sitter-typescript.wasm",
				sha256: createHash("sha256").update(bytes).digest("hex"),
			},
		};
		const cacheRoot = join(root, "grammar-cache");
		primeGrammarForTests("typescript", bytes, { manifest, cacheRoot });
		const loadGrammar = async (): Promise<{ parse: (source: string) => unknown }> => ({
			parse: (source: string) => {
				const name = source.includes("fromRemote") ? "fromRemote" : "fromLocal";
				const nameNode: Record<string, unknown> = {
					type: "identifier",
					text: name,
					startPosition: { row: 0, column: 7 },
					endPosition: { row: 0, column: 7 + name.length },
					hasError: false,
					namedChildren: [],
				};
				const fn: Record<string, unknown> = {
					type: "function_declaration",
					startPosition: { row: 0, column: 0 },
					endPosition: { row: 0, column: 30 },
					hasError: false,
					namedChildren: [],
					childForFieldName: (field: string) => (field === "name" ? nameNode : null),
				};
				const rootNode: Record<string, unknown> = {
					type: "program",
					startPosition: { row: 0, column: 0 },
					endPosition: { row: 0, column: 0 },
					hasError: false,
					namedChildren: [fn],
				};
				fn.parent = rootNode;
				return { rootNode };
			},
		});
		const provider = createAstSpanProvider({ loadGrammar: loadGrammar as never, manifest, cacheRoot });
		const symbols = await provider.outline(codePath);
		expect(symbols).toEqual([{ name: "fromRemote", kind: "function", line: 1 }]);
		expect(fake.calls).toContain(`readFile:${codePath}`);
	});
});

describe("down-tunnel: no local fallback", () => {
	test("resolver throws when the tunnel is down", async () => {
		isolate();
		setRemoteOps(undefined);
		await expect(resolveRemoteReadPath("README.md", LIVE_CWD, "devbox")).rejects.toThrow();
	});

	test("fileSnap throws when the tunnel is down", async () => {
		isolate();
		setRemoteOps(undefined);
		await expect(fileSnap("/srv/b/stat-target.txt")).rejects.toThrow();
	});

	async function captureTool() {
		const tools = new Map<string, { execute: (...args: never[]) => Promise<unknown> }>();
		regRead({
			on: () => undefined,
			registerTool: (tool: { name: string; execute: (...args: never[]) => Promise<unknown> }) => {
				tools.set(tool.name, tool);
			},
		} as never);
		return tools.get("read")!;
	}

	test("image read through regRead throws when the tunnel is down", async () => {
		const { project } = isolate();
		setRemoteOps(undefined);
		const tool = await captureTool();
		await expect(
			tool.execute("call-1", { file: "/srv/b/pic.png", mode: "verbatim" } as never, undefined as never, undefined as never, { cwd: project } as never),
		).rejects.toThrow();
	});

	test("text read through regRead throws when the tunnel is down and serves no local A bytes", async () => {
		const { project } = isolate();
		setRemoteOps(undefined);
		const tool = await captureTool();
		await expect(
			tool.execute("call-1", { file: "README.md", mode: "verbatim" } as never, undefined as never, undefined as never, { cwd: project } as never),
		).rejects.toThrow();
	});
});

describe("hasProjectEnforcementFiles remote guard", () => {
	test("returns false without probing local A in remote mode", () => {
		const { project } = isolate();
		const dir = join(project, ".pi", "agent", "enforcements");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "demo.ts"), "export {};", "utf-8");
		process.env.PI_REMOTE_ENV = "devbox";
		expect(hasProjectEnforcementFiles(project)).toBe(false);
		delete process.env.PI_REMOTE_ENV;
		expect(hasProjectEnforcementFiles(project)).toBe(true);
	});
});
describe("read tool image routing", () => {
	test("remote mode: image reads go through createReadTool with remote operations", async () => {
		const { project, fake } = isolate();
		const tools = new Map<string, { execute: (...args: never[]) => Promise<unknown> }>();
		regRead({
			on: () => undefined,
			registerTool: (tool: { name: string; execute: (...args: never[]) => Promise<unknown> }) => {
				tools.set(tool.name, tool);
			},
		} as never);
		const tool = tools.get("read")!;
		const result = (await tool.execute("call-1", { file: "/srv/b/pic.png", mode: "verbatim" } as never, undefined as never, undefined as never, { cwd: project } as never)) as {
			content: Array<{ type: string; text?: string; mimeType?: string }>;
		};
		expect(fake.calls).toContain("readFile:/srv/b/pic.png");
		// Routing contract: the builtin image read consumed remote ops (the
		// readFile call above) and produced the image branch's text note.
		// Whether a resized image block follows depends on sharp, which the
		// test container lacks, so assert the note, not the block.
		expect(result.content.some((block) => block.type === "text" && block.text?.includes("Read image file [image/png]"))).toBe(true);
	});

	test("local mode: image reads use the local builtin unchanged", async () => {
		// No remote config/env: regRead's image branch must stay the plain builtin.
		const root = mkdtempSync(join(tmpdir(), "resource-read-local-"));
		try {
			const localPng = join(root, "local.png");
			writeFileSync(localPng, PNG_BYTES);
			const tools = new Map<string, { execute: (...args: never[]) => Promise<unknown> }>();
			regRead({
				on: () => undefined,
				registerTool: (tool: { name: string; execute: (...args: never[]) => Promise<unknown> }) => {
					tools.set(tool.name, tool);
				},
			} as never);
			const tool = tools.get("read")!;
			const result = (await tool.execute("call-1", { file: localPng, mode: "verbatim" } as never, undefined as never, undefined as never, { cwd: root } as never)) as {
				content: Array<{ type: string; text?: string; mimeType?: string }>;
			};
			expect(result.content.some((block) => block.type === "text" && block.text?.includes("Read image file [image/png]"))).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("extension scans stay profile-only in remote mode", () => {
	const PROFILE = resolve("/home/u/.pi/agent");
	const REPO = resolve("/work/repo");

	test("resourceRoots returns profile-only roots when remote is requested", () => {
		const r = resourceRoots({ profileDir: PROFILE, cwd: REPO, projectTrusted: true, remote: true });
		expect(r.projectDir).toBeUndefined();
		expect(r.agentsDirs).toEqual([join(PROFILE, "agents")]);
		expect(r.skillsDirs).toEqual([join(PROFILE, "skills")]);
	});

	test("resourceRoots returns profile-only roots when PI_REMOTE_ENV names a host", () => {
		process.env.PI_REMOTE_ENV = "devbox";
		try {
			const r = resourceRoots({ profileDir: PROFILE, cwd: REPO, projectTrusted: true });
			expect(r.projectDir).toBeUndefined();
			expect(r.agentsDirs).toEqual([join(PROFILE, "agents")]);
		} finally {
			delete process.env.PI_REMOTE_ENV;
		}
	});

	test("resourceRoots is unchanged locally", () => {
		const r = resourceRoots({ profileDir: PROFILE, cwd: REPO, projectTrusted: true });
		expect(r.projectDir).toBe(join(REPO, ".pi"));
		expect(r.agentsDirs).toEqual([join(REPO, ".pi", "agents"), join(PROFILE, "agents")]);
	});

	test("projectRoots forwards remote mode", () => {
		const r = projectRoots({
			profileDir: PROFILE,
			cwd: REPO,
			isProjectTrusted: true,
			hasTrustRequiringResources: true,
			remote: true,
		});
		expect(r.projectDir).toBeUndefined();
	});

	test("enforcementRoots returns global only when remote is requested", () => {
		expect(enforcementRoots({ profileDir: PROFILE, cwd: REPO, projectTrusted: true, remote: true })).toEqual([
			{ scope: "global", dir: join(PROFILE, "enforcements") },
		]);
	});

	test("enforcementRoots returns global only when PI_REMOTE_ENV names a host", () => {
		process.env.PI_REMOTE_ENV = "devbox";
		try {
			expect(enforcementRoots({ profileDir: PROFILE, cwd: REPO, projectTrusted: true })).toEqual([
				{ scope: "global", dir: join(PROFILE, "enforcements") },
			]);
		} finally {
			delete process.env.PI_REMOTE_ENV;
		}
	});

	test("enforcementRoots is unchanged locally", () => {
		expect(enforcementRoots({ profileDir: PROFILE, cwd: REPO, projectTrusted: true })).toEqual([
			{ scope: "global", dir: join(PROFILE, "enforcements") },
			{ scope: "project", dir: join(REPO, ".pi", "agent", "enforcements") },
		]);
	});
});

describe("subagent-herdr remote-mode scans", () => {
	function captureFactory() {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const savedHerdrEnv = process.env.HERDR_ENV;
		delete process.env.HERDR_ENV;
		try {
			subagentHerdrFactory({
				on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
					handlers.set(event, handler);
				},
				registerTool: () => undefined,
			} as never);
		} finally {
			if (savedHerdrEnv === undefined) delete process.env.HERDR_ENV;
			else process.env.HERDR_ENV = savedHerdrEnv;
		}
		return handlers;
	}

	test("session_start does not read local A .pi/agents in remote mode", async () => {
		const { project } = isolate();
		process.env.PI_REMOTE_ENV = "devbox";
		const handlers = captureFactory();
		const notified: string[] = [];
		const ctx = {
			cwd: project,
			isProjectTrusted: () => false,
			hasUI: true,
			ui: { notify: (msg: string) => notified.push(msg) },
		};
		await handlers.get("session_start")!({ reason: "startup" }, ctx);
		expect(notified).toEqual([]);
	});

	test("session_start still notices local A .pi/agents locally", async () => {
		const { project, agentDir } = isolate();
		// Local mode: no PI_REMOTE_ENV, and no remote config resolution for the gate.
		delete process.env.PI_REMOTE_ENV;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		const handlers = captureFactory();
		const notified: string[] = [];
		const ctx = {
			cwd: project,
			isProjectTrusted: () => false,
			hasUI: true,
			ui: { notify: (msg: string) => notified.push(msg) },
		};
		await handlers.get("session_start")!({ reason: "startup" }, ctx);
		expect(notified).toHaveLength(1);
		expect(notified[0]).toContain(".pi/agents/");
	});

	test("before_agent_start still sources the catalogue from normalized prompt options", async () => {
		isolate();
		const handlers = captureFactory();
		expect(() =>
			handlers.get("before_agent_start")!({ systemPromptOptions: { skills: [{ name: "alpha", description: "A." }] } }, {}),
		).not.toThrow();
		expect(() => handlers.get("before_agent_start")!({ systemPromptOptions: {} }, {})).not.toThrow();
	});
});
