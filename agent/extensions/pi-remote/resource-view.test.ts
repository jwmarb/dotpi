/**
 * Task 3 (k25 / remote-resource-view): real remote-B discovery and merge in
 * the provider (`createRemoteResourceProvider`).
 *
 * The provider is exercised against a fake `RemoteOps` over an in-memory
 * POSIX tree, so every RemoteOps-only claim (allowExact discipline aside,
 * which is the real `withRemoteDiscoveryAllowance` wrapper running around
 * the discovery) is checkable without ssh: markers distinguish local-A
 * (never read — prepare never receives a local fs at all), remote-B, and
 * global-local (only ever via `input.loadLocal`).
 *
 * Run from the repo root:
 *   PI_CODING_AGENT_DIR="$PWD/agent" bun test agent/extensions/pi-remote/resource-view.test.ts
 */
import { describe, expect, test, afterEach } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";

import { parseRemoteAgent, type RemoteConfig } from "../lib/remote-config.js";
import {
	clearRemoteResourceProvider,
	makeRemoteResourceSnapshotKey,
	type RemoteResourceDiagnostic,
	type RemoteResourceSkill,
} from "../lib/remote-resource-view.js";
import { createRemoteResourceProvider, resetRemoteResourceViewForTesting } from "./resource-view.js";
import type { RemoteOps } from "../lib/remote-protocol.js";

const OPTS = { localCwd: "/home/joe/pi", agentDir: "/home/joe/.pi/agent" };
function cfg(): RemoteConfig {
	const parsed = parseRemoteAgent(["joseph@devbox"], OPTS);
	expect(parsed.config, parsed.problem).toBeDefined();
	return parsed.config!;
}

// ── Fake RemoteOps over an in-memory POSIX tree ─────────────────────────────

type Node =
	| { kind: "dir"; children: Map<string, Node>; permission?: boolean }
	| { kind: "file"; content: string; permission?: boolean }
	| { kind: "symlink"; target: string };

class FakeTree {
	root: Node = { kind: "dir", children: new Map() };

	private segments(p: string): string[] {
		return p.split("/").filter((s) => s !== "" && s !== ".");
	}

	private resolve(p: string): Node | undefined {
		let cur: Node = this.root;
		for (const seg of this.segments(p)) {
			if (cur.kind !== "dir") return undefined;
			const next = cur.children.get(seg);
			if (!next) return undefined;
			if (next.kind === "symlink") {
				const target = next.target.startsWith("/") ? next.target : `/${this.segments(p).slice(0, -1).join("/")}/${next.target}`.replace(/\/{2,}/g, "/");
				const resolved = this.resolve(target);
				if (!resolved) return undefined;
				cur = resolved;
			} else {
				cur = next;
			}
		}
		return cur;
	}

	/** Canonical (symlink-resolved) form of `p`, or undefined when absent. */
	realpath(p: string): string | undefined {
		const seen = new Set<string>();
		let cur = p;
		for (let guard = 0; guard < 40; guard++) {
			if (seen.has(cur)) return undefined;
			seen.add(cur);
			const segs = this.segments(cur);
			let prefix = "";
			let followed = false;
			for (let i = 0; i < segs.length; i++) {
				prefix += `/${segs[i]}`;
				const node = this.lookupLiteral(prefix);
				if (node?.kind === "symlink") {
					const rest = segs.slice(i + 1);
					const target = node.target.startsWith("/")
						? node.target
						: `${prefix.slice(0, prefix.lastIndexOf("/"))}/${node.target}`.replace(/\/{2,}/g, "/");
					cur = rest.length ? `${target}/${rest.join("/")}` : target;
					followed = true;
					break;
				}
			}
			if (!followed) return this.lookupLiteral(cur) ? cur : undefined;
		}
		return undefined;
	}

	private lookupLiteral(p: string): Node | undefined {
		let cur: Node = this.root;
		for (const seg of this.segments(p)) {
			if (cur.kind !== "dir") return undefined;
			const next = cur.children.get(seg);
			if (!next) return undefined;
			cur = next;
		}
		return cur;
	}

	private ensureDir(p: string): Node {
		let cur: Node = this.root;
		for (const seg of this.segments(p)) {
			if (cur.kind !== "dir") throw new Error(`tree: ${p} crosses a non-dir`);
			let next = cur.children.get(seg);
			if (!next) {
				next = { kind: "dir", children: new Map() };
				cur.children.set(seg, next);
			}
			cur = next;
		}
		return cur;
	}

	dir(p: string): this {
		this.ensureDir(p);
		return this;
	}

	file(p: string, content: string, permission = false): this {
		const segs = this.segments(p);
		const parent = this.ensureDir(`/${segs.slice(0, -1).join("/")}`);
		if (parent.kind !== "dir") throw new Error(`tree: ${p} parent is not a dir`);
		parent.children.set(segs.at(-1)!, { kind: "file", content, permission });
		return this;
	}

	symlink(p: string, target: string): this {
		const segs = this.segments(p);
		const parent = this.ensureDir(`/${segs.slice(0, -1).join("/")}`);
		if (parent.kind !== "dir") throw new Error(`tree: ${p} parent is not a dir`);
		parent.children.set(segs.at(-1)!, { kind: "symlink", target });
		return this;
	}

	stat(p: string): Node | undefined {
		return this.resolve(p);
	}
}

function codedError(message: string, code: string): Error & { code: string } {
	const err = new Error(message) as Error & { code: string };
	err.code = code;
	return err;
}

interface FakeOps extends RemoteOps {
	execCommands: string[];
}

function makeFakeOps(tree: FakeTree, home: string, liveCwd = "/srv/a/proj"): FakeOps {
	const ops: FakeOps = {
		host: "devbox",
		execCommands: [],
		async exec(req) {
			ops.execCommands.push(req.command);
			const collect = (b: Buffer): void => {
				req.onData(b);
			};
			if (req.command === `printf '%s' "$HOME"`) {
				collect(Buffer.from(home));
				return { exitCode: 0, signal: null, timedOut: false, aborted: false, pid: 1, stdoutBytes: home.length };
			}
			if (req.command.startsWith("realpath -- ")) {
				const target = req.command.slice("realpath -- ".length).trim().replace(/^'|'$/g, "");
				const canonical = tree.realpath(target);
				if (canonical === undefined) {
					return { exitCode: 1, signal: null, timedOut: false, aborted: false, pid: 1, stdoutBytes: 0 };
				}
				collect(Buffer.from(`${canonical}\n`));
				return { exitCode: 0, signal: null, timedOut: false, aborted: false, pid: 1, stdoutBytes: canonical.length + 1 };
			}
			return { exitCode: 1, signal: null, timedOut: false, aborted: false, pid: 1, stdoutBytes: 0 };
		},
		async readFile(p) {
			const node = tree.stat(p);
			if (!node) throw codedError(`not_found: ${p}`, "not_found");
			if (node.kind === "dir") throw codedError(`is_a_directory: ${p}`, "is_a_directory");
			if (node.kind !== "file") throw codedError(`not_found: ${p}`, "not_found");
			if (node.permission) throw codedError(`permission: ${p}`, "permission");
			return Buffer.from(node.content, "utf8");
		},
		async access(p) {
			const node = tree.stat(p);
			if (!node) throw codedError(`not_found: ${p}`, "not_found");
			if (node.kind === "dir" || node.kind === "file") {
				if (node.permission) throw codedError(`permission: ${p}`, "permission");
			}
		},
		async writeFile() {
			throw new Error("fake ops: writeFile must never be called by discovery");
		},
		async mkdir() {
			throw new Error("fake ops: mkdir must never be called by discovery");
		},
		async detectImageMimeType() {
			return null;
		},
		async stat(p) {
			const node = tree.stat(p);
			if (!node) throw codedError(`not_found: ${p}`, "not_found");
			if ((node.kind === "dir" || node.kind === "file") && node.permission) throw codedError(`permission: ${p}`, "permission");
			return { ino: 1, size: node.kind === "file" ? node.content.length : 0, mtimeMs: 0, ctimeMs: 0, isDir: node.kind === "dir" };
		},
		async isDirectory(p) {
			const node = tree.stat(p);
			return node?.kind === "dir";
		},
		async glob() {
			throw new Error("fake ops: glob must never be called by discovery");
		},
		async grep() {
			throw new Error("fake ops: grep must never be called by discovery");
		},
		async find() {
			throw new Error("fake ops: find must never be called by discovery");
		},
		async readdir(p) {
			const node = tree.stat(p.path);
			if (!node) throw codedError(`not_found: ${p.path}`, "not_found");
			if (node.kind !== "dir") throw codedError(`not_a_directory: ${p.path}`, "not_a_directory");
			return [...node.children.entries()]
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
				.map(([name, child]) => ({ name, isDir: child.kind === "symlink" ? tree.stat(`${p.path.replace(/\/$/, "")}/${name}`)?.kind === "dir" : child.kind === "dir" }));
		},
		async cwd() {
			return liveCwd;
		},
		async setCwd() {
			throw new Error("fake ops: setCwd must never be called by discovery");
		},
		async ping() {
			return undefined;
		},
	};
	return ops;
}

// ── Callback fixtures (the core-supplied parsers, stubbed faithfully) ───────

function skillContent(name: string, description: string): string {
	return `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`;
}

function makeCallbacks(overrides: Partial<Parameters<ReturnType<typeof createRemoteResourceProvider>["prepare"]>[0]> = {}) {
	return {
		loadLocal: async () => ({ skills: [] as RemoteResourceSkill[], diagnostics: [] as RemoteResourceDiagnostic[], contextFiles: [] as Array<{ path: string; content: string }> }),
		parseSkillContent: (filePath: string, content: string, source: { source: string; scope?: string; origin?: string; baseDir?: string }) => {
			const match = /^---\n([\s\S]*?)\n---/.exec(content);
			const fm: Record<string, string> = {};
			if (match) {
				for (const line of match[1]!.split("\n")) {
					const [k, ...rest] = line.split(":");
					if (k && rest.length) fm[k.trim()] = rest.join(":").trim();
				}
			}
			if (!fm.description) return { skill: null, diagnostics: [{ type: "warning" as const, message: "description is required", path: filePath }] };
			const baseDir = source.baseDir ?? filePath.slice(0, filePath.lastIndexOf("/"));
			return {
				skill: {
					name: fm.name ?? filePath.slice(filePath.lastIndexOf("/") + 1, -".md".length),
					description: fm.description,
					filePath,
					baseDir,
					sourceInfo: { source: source.source, scope: source.scope, origin: source.origin, baseDir },
					disableModelInvocation: false,
				},
				diagnostics: [],
			};
		},
		// Mirrors K prefixIgnorePattern: prefix + "**/" for unanchored patterns.
		ignoreRulesFromContent: (content: string, prefix: string) =>
			content
				.split(/\r?\n/)
				.map((line) => {
					const trimmed = line.trim();
					if (!trimmed || trimmed.startsWith("#")) return null;
					let pattern = line;
					let negated = false;
					if (pattern.startsWith("!")) {
						negated = true;
						pattern = pattern.slice(1);
					}
					if (prefix) {
						const anchored = pattern.trimEnd().slice(0, -1).includes("/");
						if (pattern.startsWith("/")) pattern = pattern.slice(1);
						pattern = `${prefix}${anchored ? "" : "**/"}${pattern}`;
					}
					return negated ? `!${pattern}` : pattern;
				})
				.filter((p): p is string => Boolean(p)),
		...overrides,
	};
}

function prepareInput(tree: FakeTree, home = "/home/u", liveCwd = "/srv/a/proj", overrides = {}) {
	const ops = makeFakeOps(tree, home, liveCwd);
	const provider = createRemoteResourceProvider(cfg(), { ensureReady: async () => ops });
	return { provider, ops, input: { reason: "startup" as const, ...makeCallbacks(), ...overrides } };
}

afterEach(() => {
	clearRemoteResourceProvider();
	if (process.env.PI_REMOTE_ENV !== undefined) delete process.env.PI_REMOTE_ENV;
});

// ── Merge ranks and A/B/global markers ──────────────────────────────────────

describe("merge ranks and markers", () => {
	test("B settings rank 0 beats B auto rank 1 beats global settings/auto/package ranks 2/3/4; first name wins with diagnostics", async () => {
		const tree = new FakeTree()
			.file("/srv/a/proj/.pi/settings.json", JSON.stringify({ skills: ["skills/settings-skill/SKILL.md", "skills/shared/SKILL.md"], packages: ["npm:must-not-install"] }))
			.file("/srv/a/proj/.pi/skills/settings-skill/SKILL.md", skillContent("settings-skill", "B settings skill."))
			.file("/srv/a/proj/.pi/skills/shared/SKILL.md", skillContent("shared", "B settings version."))
			.file("/srv/a/proj/.pi/skills/pi-auto/SKILL.md", skillContent("pi-auto", "B .pi auto skill."))
			.file("/srv/a/.agents/skills/agents-auto/SKILL.md", skillContent("agents-auto", "B ancestor .agents skill."))
			.file("/srv/a/.agents/skills/shared/SKILL.md", skillContent("shared", "B ancestor version."))
			.file("/home/u/.agents/skills/home-skill/SKILL.md", skillContent("home-skill", "Remote global, must be excluded."));
		const globalSkill = (name: string, filePath: string, source: string, origin: "top-level" | "package"): RemoteResourceSkill => ({
			name,
			description: `${name} global.`,
			filePath,
			baseDir: filePath.slice(0, filePath.lastIndexOf("/")),
			sourceInfo: { source, scope: "user", origin },
			disableModelInvocation: false,
		});
		const { provider, ops, input } = prepareInput(tree, "/home/u", "/srv/a/proj", {
			loadLocal: async () => ({
				skills: [
					globalSkill("global-settings", "/home/joe/.pi/agent/skills/gs/SKILL.md", "local", "top-level"),
					globalSkill("global-auto", "/home/joe/.pi/agent/skills/ga/SKILL.md", "auto", "top-level"),
					globalSkill("global-package", "/home/joe/.pi/agent/packages/pk/skills/gp/SKILL.md", "local", "package"),
					globalSkill("shared", "/home/joe/.pi/agent/skills/shared/SKILL.md", "local", "top-level"),
				],
				diagnostics: [{ type: "warning" as const, message: "global diagnostic" }],
				contextFiles: [{ path: "/home/joe/.pi/agent/AGENTS.md", content: "GLOBAL_CONTEXT" }],
			}),
		});
		const snapshot = await provider.prepare(input);
		expect(snapshot.error).toBeUndefined();
		expect(snapshot.key).toBe(makeRemoteResourceSnapshotKey("remote", "devbox", "/srv/a/proj"));
		expect(snapshot.skills.map((s) => s.name)).toEqual([
			"settings-skill",
			"shared",
			"pi-auto",
			"agents-auto",
			"global-settings",
			"global-auto",
			"global-package",
		]);
		const shared = snapshot.skills.find((s) => s.name === "shared")!;
		expect(shared.filePath).toBe("/srv/a/proj/.pi/skills/shared/SKILL.md");
		expect(shared.description).toBe("B settings version.");
		// Losers: ancestor B copy and global copy, each with winner/loser diagnostics.
		const collisions = snapshot.diagnostics.filter((d) => d.type === "collision");
		expect(collisions).toHaveLength(2);
		for (const d of collisions) {
			expect(d.collision).toMatchObject({ winnerPath: "/srv/a/proj/.pi/skills/shared/SKILL.md", name: "shared" });
		}
		expect(collisions.map((d) => d.collision!.loserPath).sort()).toEqual([
			"/home/joe/.pi/agent/skills/shared/SKILL.md",
			"/srv/a/.agents/skills/shared/SKILL.md",
		]);
		// Raw B bytes retained; global skills are not retained remotely.
		expect(snapshot.skillContents.get("/srv/a/proj/.pi/skills/settings-skill/SKILL.md")).toContain("settings-skill");
		expect(snapshot.skillContents.has("/home/joe/.pi/agent/skills/gs/SKILL.md")).toBe(false);
		// B packages are never installed: no exec ran npm/git.
		expect(ops.execCommands.join("\n")).not.toMatch(/npm|git /);
		// Global home exclusion: /home/u is not an ancestor here, so home-skill is simply undiscovered.
		expect(snapshot.skills.map((s) => s.name)).not.toContain("home-skill");
		expect(snapshot.projectResourcesPresent).toBe(true);
		expect(snapshot.remoteAllowedRoots).toContain("/srv/a/proj");
		expect(snapshot.remoteAllowedRoots).toContain("/srv/a/proj/.pi/skills");
		expect(snapshot.remoteAllowedRoots).toContain("/srv/a/.agents/skills");
		expect(snapshot.diagnostics.map((d) => d.message)).toContain("global diagnostic");
	});

	test("prepare does not commit until commit() is called; skillContent reads only retained remote content", async () => {
		const tree = new FakeTree().file("/srv/a/proj/.pi/skills/one/SKILL.md", skillContent("one", "One."));
		const { provider, input } = prepareInput(tree);
		const snapshot = await provider.prepare(input);
		expect(provider.current()).toBeUndefined();
		expect(provider.skillContent("/srv/a/proj/.pi/skills/one/SKILL.md")).toBeUndefined();
		provider.commit(snapshot);
		expect(provider.current()).toBe(snapshot);
		expect(provider.skillContent("/srv/a/proj/.pi/skills/one/SKILL.md")).toContain("One.");
		expect(provider.skillContent("/srv/a/proj/.pi/skills/one/other.md")).toBeUndefined();
		resetRemoteResourceViewForTesting();
		expect(provider.current()).toBeUndefined();
		expect(provider.skillContent("/srv/a/proj/.pi/skills/one/SKILL.md")).toBeUndefined();
	});

	test("a failed prepare replaces a committed snapshot with an empty error snapshot and invalidates", async () => {
		const tree = new FakeTree().file("/srv/a/proj/.pi/skills/one/SKILL.md", skillContent("one", "One."));
		const { provider, input } = prepareInput(tree);
		provider.commit(await provider.prepare(input));
		expect(provider.current()?.error).toBeUndefined();
		// Now break discovery: permission error on the skills root.
		tree.file("/srv/a/proj/.pi/skills/bad/SKILL.md", skillContent("bad", "Bad."), true);
		const failed = await provider.prepare(input);
		expect(failed.error).toBeTruthy();
		expect(failed.skills).toEqual([]);
		expect(failed.skillContents.size).toBe(0);
		expect(provider.current()).toBe(failed);
		expect(provider.skillContent("/srv/a/proj/.pi/skills/one/SKILL.md")).toBeUndefined();
	});

	test("invalidate stores an error snapshot for the last known host/cwd", async () => {
		const tree = new FakeTree().file("/srv/a/proj/.pi/skills/one/SKILL.md", skillContent("one", "One."));
		const { provider, input } = prepareInput(tree);
		provider.commit(await provider.prepare(input));
		provider.invalidate("tunnel went away");
		const current = provider.current()!;
		expect(current.error).toBe("tunnel went away");
		expect(current.cwd).toBe("/srv/a/proj");
		expect(current.key).toBe(makeRemoteResourceSnapshotKey("remote", "devbox", "/srv/a/proj"));
		expect(current.remoteAllowedRoots).toEqual([]);
	});
});

// ── Settings overrides ──────────────────────────────────────────────────────

describe("B settings skill overrides", () => {
	test("! patterns disable auto skills, + re-includes, and explicit entries load from settings only", async () => {
		const tree = new FakeTree()
			.file("/srv/a/proj/.pi/settings.json", JSON.stringify({ skills: ["!skills/pi-auto/SKILL.md", "+skills/pi-auto/SKILL.md", "-skills/pi-two/SKILL.md"] }))
			.file("/srv/a/proj/.pi/skills/pi-auto/SKILL.md", skillContent("pi-auto", "Auto."))
			.file("/srv/a/proj/.pi/skills/pi-two/SKILL.md", skillContent("pi-two", "Two."));
		const { provider, input } = prepareInput(tree);
		const snapshot = await provider.prepare(input);
		expect(snapshot.error).toBeUndefined();
		// ! then + : pi-auto re-included; - force-excludes pi-two.
		expect(snapshot.skills.map((s) => s.name)).toEqual(["pi-auto"]);
	});

	test("malformed settings JSON aborts and invalidates", async () => {
		const tree = new FakeTree().file("/srv/a/proj/.pi/settings.json", "{ not json");
		const { provider, input } = prepareInput(tree);
		const snapshot = await provider.prepare(input);
		expect(snapshot.error).toMatch(/settings\.json/);
		expect(provider.current()).toBe(snapshot);
	});

	test("non-array skills in settings aborts", async () => {
		const tree = new FakeTree().file("/srv/a/proj/.pi/settings.json", JSON.stringify({ skills: "skills/one" }));
		const { provider, input } = prepareInput(tree);
		const snapshot = await provider.prepare(input);
		expect(snapshot.error).toBeTruthy();
		expect(snapshot.skills).toEqual([]);
	});
});

// ── Context files ───────────────────────────────────────────────────────────

describe("B context files", () => {
	test("candidate precedence, root-first order, one file per directory", async () => {
		const tree = new FakeTree()
			.file("/srv/a/proj/AGENTS.md", "SUB")
			.file("/srv/a/proj/CLAUDE.md", "SUB_CLAUDE")
			.file("/srv/a/AGENTS.override.md", "ROOT_OVERRIDE")
			.file("/srv/a/AGENTS.md", "ROOT_AGENTS")
			.file("/srv/CLAUDE.MD", "TOP_CLAUDE");
		const { provider, input } = prepareInput(tree, "/home/u", "/srv/a/proj");
		const snapshot = await provider.prepare(input);
		expect(snapshot.error).toBeUndefined();
		expect(snapshot.contextFiles.map((f) => [f.path, f.content])).toEqual([
			["/srv/CLAUDE.MD", "TOP_CLAUDE"],
			["/srv/a/AGENTS.override.md", "ROOT_OVERRIDE"],
			["/srv/a/proj/AGENTS.md", "SUB"],
		]);
		expect(snapshot.remoteAllowedFiles).toEqual(["/srv/CLAUDE.MD", "/srv/a/AGENTS.override.md", "/srv/a/proj/AGENTS.md"]);
	});

	test("worktree shadow suppression: the main repo's same-basename file is dropped", async () => {
		const tree = new FakeTree()
			.file("/srv/main/worktree/.git", "gitdir: /srv/main/.git/worktrees/worktree\n")
			.file("/srv/main/.git/worktrees/worktree/HEAD", "ref: refs/heads/wt\n")
			.file("/srv/main/.git/worktrees/worktree/commondir", "../..\n")
			.file("/srv/main/worktree/AGENTS.md", "WORKTREE")
			.file("/srv/main/AGENTS.md", "MAIN");
		const { provider, input } = prepareInput(tree, "/home/u", "/srv/main/worktree");
		const snapshot = await provider.prepare(input);
		expect(snapshot.error).toBeUndefined();
		expect(snapshot.contextFiles.map((f) => [f.path, f.content])).toEqual([["/srv/main/worktree/AGENTS.md", "WORKTREE"]]);
	});
});

// ── Skill collection semantics ──────────────────────────────────────────────

describe("skill collection", () => {
	test(".pi root loose Markdown included, .agents root loose excluded, subdirectory loose included, dot-dirs and node_modules skipped", async () => {
		const tree = new FakeTree()
			.file("/srv/a/proj/.pi/skills/root-loose.md", skillContent("root-loose", "Root loose."))
			.file("/srv/a/proj/.pi/skills/group/sub-loose.md", skillContent("pi-sub-loose", "Sub loose in .pi."))
			.file("/srv/a/proj/.pi/skills/group/SKILL.md", skillContent("group-skill", "Group skill."))
			.file("/srv/a/proj/.pi/skills/.hidden/SKILL.md", skillContent("hidden", "Hidden."))
			.file("/srv/a/proj/.pi/skills/node_modules/pkg/SKILL.md", skillContent("nm", "Node modules."))
			.file("/srv/a/.agents/skills/agents-root-loose.md", skillContent("agents-root-loose", "Agents root loose."))
			.file("/srv/a/.agents/skills/group/agents-sub-loose.md", skillContent("agents-sub-loose", "Agents sub loose."))
			.file("/srv/a/.agents/skills/group/SKILL.md", skillContent("agents-group", "Agents group."));
		const { provider, input } = prepareInput(tree, "/home/u", "/srv/a/proj");
		const snapshot = await provider.prepare(input);
		expect(snapshot.error).toBeUndefined();
		const names = snapshot.skills.map((s) => s.name).sort();
		// .pi root loose in; group has SKILL.md so its loose file is shadowed by the
		// SKILL.md early return; .agents root loose out; .agents group SKILL.md in.
		expect(names).toEqual(["agents-group", "group-skill", "root-loose"]);
	});

	test("a directory with SKILL.md does not recurse into its children", async () => {
		const tree = new FakeTree()
			.file("/srv/a/proj/.pi/skills/outer/SKILL.md", skillContent("outer", "Outer."))
			.file("/srv/a/proj/.pi/skills/outer/inner/SKILL.md", skillContent("inner", "Inner."));
		const { provider, input } = prepareInput(tree);
		const snapshot = await provider.prepare(input);
		expect(snapshot.skills.map((s) => s.name)).toEqual(["outer"]);
	});

	test("ignore files (.gitignore/.ignore/.fdignore) exclude entries, including nested rules", async () => {
		const tree = new FakeTree()
			.file("/srv/a/proj/.pi/skills/.gitignore", "ignored.md\nskip-me/\n")
			.file("/srv/a/proj/.pi/skills/kept/SKILL.md", skillContent("kept", "Kept."))
			.file("/srv/a/proj/.pi/skills/ignored.md", skillContent("ignored", "Ignored."))
			.file("/srv/a/proj/.pi/skills/skip-me/SKILL.md", skillContent("skipped", "Skipped."))
			.file("/srv/a/proj/.pi/skills/nested/.ignore", "nested-ignored.md\n")
			.file("/srv/a/proj/.pi/skills/nested/nested-ignored.md", skillContent("nested-ignored", "Nested ignored."))
			.file("/srv/a/proj/.pi/skills/nested/nested-kept/SKILL.md", skillContent("nested-kept", "Nested kept."))
			.file("/srv/a/.agents/skills/.fdignore", "fd-ignored.md\n")
			.file("/srv/a/.agents/skills/fd-ignored.md", skillContent("fd-ignored", "FD ignored."))
			.file("/srv/a/.agents/skills/fd-kept/SKILL.md", skillContent("fd-kept", "FD kept."));
		const { provider, input } = prepareInput(tree, "/home/u", "/srv/a/proj");
		const snapshot = await provider.prepare(input);
		expect(snapshot.error).toBeUndefined();
		expect(snapshot.skills.map((s) => s.name).sort()).toEqual(["fd-kept", "kept", "nested-kept"]);
	});

	test("ancestor .agents/skills discovery stops at the remote git root", async () => {
		const tree = new FakeTree()
			.dir("/srv/repo/.git")
			.file("/srv/repo/.git/HEAD", "ref: refs/heads/main\n")
			.file("/srv/repo/.agents/skills/inside/SKILL.md", skillContent("inside", "Inside git root."))
			.file("/srv/.agents/skills/outside/SKILL.md", skillContent("outside", "Above git root."));
		const { provider, input } = prepareInput(tree, "/home/u", "/srv/repo/sub");
		const snapshot = await provider.prepare(input);
		expect(snapshot.error).toBeUndefined();
		expect(snapshot.skills.map((s) => s.name)).toEqual(["inside"]);
	});

	test("the remote global ~/.agents/skills is excluded from ancestor discovery", async () => {
		const tree = new FakeTree()
			.file("/home/u/.agents/skills/global-home/SKILL.md", skillContent("global-home", "Global home."))
			.file("/home/u/proj/.agents/skills/local/SKILL.md", skillContent("local", "Local."));
		const { provider, input } = prepareInput(tree, "/home/u", "/home/u/proj/sub");
		const snapshot = await provider.prepare(input);
		expect(snapshot.error).toBeUndefined();
		expect(snapshot.skills.map((s) => s.name)).toEqual(["local"]);
	});
});

// ── Canonicalization ────────────────────────────────────────────────────────

describe("canonicalization", () => {
	test("a symlink escaping the skill root rejects the whole prepare", async () => {
		const tree = new FakeTree()
			.symlink("/srv/a/proj/.pi/skills/link", "/srv/elsewhere")
			.file("/srv/elsewhere/evil/SKILL.md", skillContent("evil", "Evil."))
			.file("/srv/a/proj/.pi/skills/good/SKILL.md", skillContent("good", "Good."));
		const { provider, input } = prepareInput(tree);
		const snapshot = await provider.prepare(input);
		expect(snapshot.error).toMatch(/canonical|escape|realpath/i);
		expect(snapshot.skills).toEqual([]);
		expect(provider.current()).toBe(snapshot);
	});

		test("a symlink to a sibling-prefix directory (skills-other) rejects the prepare", async () => {
		const tree = new FakeTree()
			.symlink("/srv/a/.agents/skills/link", "/srv/a/.agents/skills-other")
			.file("/srv/a/.agents/skills-other/evil/SKILL.md", skillContent("evil", "Evil."));
		const { provider, input } = prepareInput(tree);
		const snapshot = await provider.prepare(input);
		expect(snapshot.error).toBeTruthy();
		expect(snapshot.skills).toEqual([]);
	});
});

// ── Fail-closed errors ──────────────────────────────────────────────────────

describe("fail-closed errors", () => {
	test("tunnel failure (ensureReady throws) produces an empty error snapshot", async () => {
		const provider = createRemoteResourceProvider(cfg(), {
			ensureReady: async () => {
				throw new Error('tunnel unavailable for host "devbox": down');
			},
		});
		const snapshot = await provider.prepare({ reason: "startup", ...makeCallbacks(), target: { host: "devbox", cwd: "/srv/a/proj" } });
		expect(snapshot.error).toMatch(/tunnel unavailable/);
		expect(snapshot.skills).toEqual([]);
		expect(snapshot.contextFiles).toEqual([]);
		expect(provider.current()).toBe(snapshot);
	});

	test("permission errors abort; only not_found is optional absence", async () => {
		const tree = new FakeTree().file("/srv/a/proj/.pi/skills/secret/SKILL.md", skillContent("secret", "Secret."), true);
		// Force the stat of the skill file to be a permission error via a
		// permission-marked file: discovery stats it before reading.
		const { provider, input } = prepareInput(tree);
		const snapshot = await provider.prepare(input);
		expect(snapshot.error).toMatch(/permission/);
	});

	test("permission error reading a context file aborts", async () => {
		const tree = new FakeTree().file("/srv/a/proj/AGENTS.md", "SECRET", true);
		const { provider, input } = prepareInput(tree);
		const snapshot = await provider.prepare(input);
		expect(snapshot.error).toMatch(/permission/);
	});

	test("a throwing parseSkillContent aborts and invalidates", async () => {
		const tree = new FakeTree().file("/srv/a/proj/.pi/skills/one/SKILL.md", skillContent("one", "One."));
		const { provider, input } = prepareInput(tree, "/home/u", "/srv/a/proj", {
			parseSkillContent: () => {
				throw new Error("frontmatter exploded");
			},
		});
		const snapshot = await provider.prepare(input);
		expect(snapshot.error).toMatch(/frontmatter exploded/);
		expect(provider.current()).toBe(snapshot);
	});

	test("missing .pi/skills and missing context files are a clean empty success", async () => {
		const tree = new FakeTree().dir("/srv/a/proj");
		const { provider, input } = prepareInput(tree);
		const snapshot = await provider.prepare(input);
		expect(snapshot.error).toBeUndefined();
		expect(snapshot.skills).toEqual([]);
		expect(snapshot.contextFiles).toEqual([]);
		expect(snapshot.projectResourcesPresent).toBe(false);
		expect(snapshot.remoteAllowedRoots).toEqual(["/srv/a/proj"]);
	});
});

// ── Local allowance ─────────────────────────────────────────────────────────

describe("allowLocalResource / registerGlobalResourceRoot", () => {
	test("only agentDir, the exact local ~/.agents, and registered global roots are local", () => {
		const provider = createRemoteResourceProvider(cfg());
		expect(provider.allowLocalResource("/home/joe/.pi/agent/skills/x")).toBe(true);
		expect(provider.allowLocalResource(join(homedir(), ".agents", "skills", "x"))).toBe(true);
		expect(provider.allowLocalResource(join(homedir(), ".agents-other", "x"))).toBe(false);
		expect(provider.allowLocalResource("/home/joe/pi/.pi/skills/x")).toBe(false); // projectPiDir
		expect(provider.allowLocalResource("/home/joe/.pi/packages/pkg/skills/x")).toBe(false);
		provider.registerGlobalResourceRoot("/home/joe/.pi/packages/pkg");
		expect(provider.allowLocalResource("/home/joe/.pi/packages/pkg/skills/x")).toBe(true);
		expect(provider.allowLocalResource("/home/joe/.pi/packages/pkg-other/skills/x")).toBe(false);
		expect(provider.allowLocalResource("relative/path")).toBe(false);
	});

	test("isRemoteRequested follows non-local PI_REMOTE_ENV; currentCwd follows the last prepare", async () => {
		const provider = createRemoteResourceProvider(cfg());
		expect(provider.isRemoteRequested()).toBe(false);
		process.env.PI_REMOTE_ENV = "devbox";
		expect(provider.isRemoteRequested()).toBe(true);
		const tree = new FakeTree().dir("/srv/a/proj");
		const { provider: preparedProvider, input } = prepareInput(tree, "/home/u", "/srv/a/proj");
		await preparedProvider.prepare(input);
		expect(preparedProvider.currentCwd()).toBe("/srv/a/proj");
		delete process.env.PI_REMOTE_ENV;
	});
});
