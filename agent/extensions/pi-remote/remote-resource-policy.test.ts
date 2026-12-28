/**
 * Task 2 (k25 / remote-resource-view): the discovery-only allowance, the
 * virtual resource path policy, `ensureReady`, and `preserveReady`.
 *
 * Pure-policy tests run `mapVirtualResourcePath` / `mapPath` /
 * `resolveLsPath` directly. Tunnel tests run the registry against a fake
 * `spawn` (the same seam `lib/remote-tunnel.test.ts` uses), so the
 * allowance is exercised through real `opsFor` ops without ssh.
 *
 * Run from the repo root:
 *   PI_CODING_AGENT_DIR="$PWD/agent" bun test agent/extensions/pi-remote/remote-resource-policy.test.ts
 */
import { describe, expect, test, afterEach } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { SpawnOptions } from "node:child_process";

import { AGENT_VERSION, PROTOCOL_VERSION, EXPECTED_VERSION_LINE, encodeB64, type Frame } from "../lib/remote-protocol.js";
import { REMOTE_BINARY } from "../lib/remote-config.js";
import {
	mapPath,
	mapVirtualResourcePath,
	parseRemoteAgent,
	registerGlobalResourceRoot,
	resolveLsPath,
	withPendingRemoteTarget,
	type RemoteConfig,
	type RemoteHostConfig,
} from "../lib/remote-config.js";
import {
	ensureReady,
	opsFor,
	setTunnelDepsForTesting,
	startAll,
	stopAll,
	tunnelStates,
	withRemoteDiscoveryAllowance,
} from "../lib/remote-tunnel.js";
import { tunnelStatesDir } from "../lib/tunnel-states.js";
import {
	clearRemoteResourceProvider,
	makeRemoteResourceSnapshotKey,
	registerRemoteResourceProvider,
	type RemoteResourceSnapshot,
} from "../lib/remote-resource-view.js";

// ── Pure policy fixtures ────────────────────────────────────────────────────

const LIST: string[] = ["joseph@devbox", "ops:s3cr3t@prodbox"];
const OPTS = { localCwd: "/home/joe/pi", agentDir: "/home/joe/.pi/agent" };
const DEVBOX: RemoteHostConfig = { name: "devbox", target: "joseph@devbox" };
const PRODBOX: RemoteHostConfig = { name: "prodbox", target: "ops@prodbox" };
function cfg(): RemoteConfig {
	const parsed = parseRemoteAgent(LIST, OPTS);
	expect(parsed.config, parsed.problem).toBeDefined();
	return parsed.config!;
}

function snapshotWith(roots: readonly string[], files: readonly string[], error?: string, host = "devbox", cwd = "/srv/a"): RemoteResourceSnapshot {
	return {
		key: makeRemoteResourceSnapshotKey("remote", host, cwd),
		cwd,
		skills: [],
		contextFiles: [],
		skillContents: new Map<string, string>(),
		diagnostics: [],
		projectResourcesPresent: true,
		remoteAllowedRoots: roots,
		remoteAllowedFiles: files,
		...(error !== undefined ? { error } : {}),
	};
}

function installSnapshot(snapshot: RemoteResourceSnapshot): void {
	registerRemoteResourceProvider({
		prepare: async () => snapshot,
		current: () => snapshot,
		commit: () => {},
		invalidate: () => {},
		skillContent: () => undefined,
		isRemoteRequested: () => true,
		currentCwd: () => snapshot.cwd,
		allowLocalResource: () => false,
		registerGlobalResourceRoot: () => {},
	});
}

/** Install `snapshot` and count `current()` fetches, so a decision can be proven to fetch once. */
function installCountingSnapshot(snapshot: RemoteResourceSnapshot): { calls: number } {
	const counter = { calls: 0 };
	registerRemoteResourceProvider({
		prepare: async () => snapshot,
		current: () => {
			counter.calls += 1;
			return snapshot;
		},
		commit: () => {},
		invalidate: () => {},
		skillContent: () => undefined,
		isRemoteRequested: () => true,
		currentCwd: () => snapshot.cwd,
		allowLocalResource: () => false,
		registerGlobalResourceRoot: () => {},
	});
	return counter;
}

function withRemoteEnv<T>(value: string | undefined, fn: () => T): T {
	const saved = process.env.PI_REMOTE_ENV;
	if (value === undefined) delete process.env.PI_REMOTE_ENV;
	else process.env.PI_REMOTE_ENV = value;
	try {
		return fn();
	} finally {
		if (saved === undefined) delete process.env.PI_REMOTE_ENV;
		else process.env.PI_REMOTE_ENV = saved;
	}
}

afterEach(() => {
	clearRemoteResourceProvider();
	if (process.env.PI_REMOTE_ENV !== undefined) delete process.env.PI_REMOTE_ENV;
});

describe("mapVirtualResourcePath", () => {
	test("agentDir and registered global roots stay local; unregistered local paths error", () => {
		const c = cfg();
		expect(mapVirtualResourcePath(c, DEVBOX, "/home/joe/.pi/agent/skills/x", "/srv/a")).toEqual({ kind: "local" });
		registerGlobalResourceRoot(c, "/home/joe/.pi/packages/my-pkg");
		expect(mapVirtualResourcePath(c, DEVBOX, "/home/joe/.pi/packages/my-pkg/skills/x", "/srv/a")).toEqual({ kind: "local" });
		// A package root that was never registered is not a local exception.
		expect(mapVirtualResourcePath(c, DEVBOX, "/home/joe/.pi/packages/other/skills/x", "/srv/a").kind).toBe("error");
		// The exact local user ~/.agents installation is a local exception.
		expect(mapVirtualResourcePath(c, DEVBOX, join(homedir(), ".agents", "skills", "x"), "/srv/a")).toEqual({ kind: "local" });
		expect(mapVirtualResourcePath(c, DEVBOX, join(homedir(), ".agents-other", "x"), "/srv/a").kind).toBe("error");
	});

	test("registerGlobalResourceRoot normalizes, dedupes, and refuses roots inside localCwd or non-absolute paths", () => {
		const c = cfg();
		registerGlobalResourceRoot(c, "/home/joe/.pi/packages/my-pkg/");
		registerGlobalResourceRoot(c, "/home/joe/.pi/packages/my-pkg");
		registerGlobalResourceRoot(c, "relative/pkg");
		registerGlobalResourceRoot(c, "/home/joe/pi/pkg"); // inside localCwd: a project path, not global
		registerGlobalResourceRoot(c, "/home/joe/.pi/agent"); // already the agent dir
		expect(c.globalResourceRoots).toEqual(["/home/joe/.pi/packages/my-pkg"]);
	});

	test("registerGlobalResourceRoot refuses ancestor roots containing localCwd or agentDir", () => {
		const c = cfg();
		// Ancestors of localCwd (/home/joe/pi) and of agentDir (/home/joe/.pi/agent).
		registerGlobalResourceRoot(c, "/home/joe");
		registerGlobalResourceRoot(c, "/home/joe/pi");
		registerGlobalResourceRoot(c, "/home/joe/.pi");
		registerGlobalResourceRoot(c, "/home");
		registerGlobalResourceRoot(c, "/");
		// A genuine sibling global root still registers.
		registerGlobalResourceRoot(c, "/home/joe/.pi/packages/my-pkg");
		expect(c.globalResourceRoots).toEqual(["/home/joe/.pi/packages/my-pkg"]);
	});

	test("live-cwd and localCwd-relative paths map into the live cwd", () => {
		const c = cfg();
		expect(mapVirtualResourcePath(c, DEVBOX, "/srv/a/sub/file.ts", "/srv/a")).toEqual({ kind: "remote", path: "/srv/a/sub/file.ts" });
		expect(mapVirtualResourcePath(c, DEVBOX, "/srv/a", "/srv/a")).toEqual({ kind: "remote", path: "/srv/a" });
		expect(mapVirtualResourcePath(c, DEVBOX, "/home/joe/pi/src/a.ts", "/srv/a")).toEqual({ kind: "remote", path: "/srv/a/src/a.ts" });
		expect(mapVirtualResourcePath(c, DEVBOX, "src/a.ts", "/srv/a")).toEqual({ kind: "remote", path: "/srv/a/src/a.ts" });
	});

	test("projectPiDir is not a general exception: it maps into the live cwd and re-checks", () => {
		const c = cfg();
		// Legacy mapPath would return local; the virtual policy maps it remote.
		expect(mapVirtualResourcePath(c, DEVBOX, "/home/joe/pi/.pi/settings.json", "/srv/a")).toEqual({ kind: "remote", path: "/srv/a/.pi/settings.json" });
		expect(mapVirtualResourcePath(c, DEVBOX, ".pi/settings.json", "/srv/a")).toEqual({ kind: "remote", path: "/srv/a/.pi/settings.json" });
		// With no live cwd there is nothing to map into: error, never local.
		expect(mapVirtualResourcePath(c, DEVBOX, "/home/joe/pi/.pi/settings.json", "").kind).toBe("error");
	});

	test("committed snapshot skill baseDirs and exact context files are allowed; anything else above the live cwd errors", () => {
		const c = cfg();
		installSnapshot(snapshotWith(["/srv/a", "/srv/ancestor/.agents/skills"], ["/srv/ancestor/AGENTS.md"]));
		expect(mapVirtualResourcePath(c, DEVBOX, "/srv/ancestor/.agents/skills/foo/SKILL.md", "/srv/a")).toEqual({
			kind: "remote",
			path: "/srv/ancestor/.agents/skills/foo/SKILL.md",
		});
		expect(mapVirtualResourcePath(c, DEVBOX, "/srv/ancestor/AGENTS.md", "/srv/a")).toEqual({ kind: "remote", path: "/srv/ancestor/AGENTS.md" });
		// An exact context file is exact only: its neighbours are not allowed.
		expect(mapVirtualResourcePath(c, DEVBOX, "/srv/ancestor/OTHER.md", "/srv/a").kind).toBe("error");
		// A sibling-prefix of a committed root is not within it.
		expect(mapVirtualResourcePath(c, DEVBOX, "/srv/ancestor/.agents/skills-other/foo", "/srv/a").kind).toBe("error");
		expect(mapVirtualResourcePath(c, DEVBOX, "/srv/ancestor/.agents", "/srv/a").kind).toBe("error");
	});

	test("without a committed snapshot, ancestor paths above the live cwd error", () => {
		const c = cfg();
		expect(mapVirtualResourcePath(c, DEVBOX, "/srv/ancestor/.agents/skills/foo/SKILL.md", "/srv/a").kind).toBe("error");
		expect(mapVirtualResourcePath(c, DEVBOX, "/srv/ancestor/AGENTS.md", "/srv/a").kind).toBe("error");
	});

	test("an error snapshot commits nothing: committed roots and files fail closed", () => {
		const c = cfg();
		installSnapshot(snapshotWith(["/srv/a", "/srv/ancestor/.agents/skills"], ["/srv/ancestor/AGENTS.md"], "tunnel unavailable"));
		expect(mapVirtualResourcePath(c, DEVBOX, "/srv/ancestor/.agents/skills/foo/SKILL.md", "/srv/a").kind).toBe("error");
		expect(mapVirtualResourcePath(c, DEVBOX, "/srv/ancestor/AGENTS.md", "/srv/a").kind).toBe("error");
		// The live cwd itself still maps.
		expect(mapVirtualResourcePath(c, DEVBOX, "/srv/a/x", "/srv/a")).toEqual({ kind: "remote", path: "/srv/a/x" });
	});

	test("a snapshot for another host commits nothing for this host", () => {
		const c = cfg();
		// Key and cwd are for prodbox at /srv/a, not devbox.
		installSnapshot(snapshotWith(["/srv/ancestor/.agents/skills"], ["/srv/ancestor/AGENTS.md"], undefined, "prodbox", "/srv/a"));
		expect(mapVirtualResourcePath(c, DEVBOX, "/srv/ancestor/.agents/skills/foo/SKILL.md", "/srv/a").kind).toBe("error");
		expect(mapVirtualResourcePath(c, DEVBOX, "/srv/ancestor/AGENTS.md", "/srv/a").kind).toBe("error");
		// The live cwd itself still maps, independently of the snapshot.
		expect(mapVirtualResourcePath(c, DEVBOX, "/srv/a/x", "/srv/a")).toEqual({ kind: "remote", path: "/srv/a/x" });
	});

	test("a snapshot for another live cwd commits nothing, and a key/cwd mismatch commits nothing", () => {
		const c = cfg();
		installSnapshot(snapshotWith(["/srv/ancestor/.agents/skills"], ["/srv/ancestor/AGENTS.md"], undefined, "devbox", "/srv/other"));
		expect(mapVirtualResourcePath(c, DEVBOX, "/srv/ancestor/.agents/skills/foo/SKILL.md", "/srv/a").kind).toBe("error");
		// At the snapshot's own cwd the same allowances apply.
		expect(mapVirtualResourcePath(c, DEVBOX, "/srv/ancestor/AGENTS.md", "/srv/other")).toEqual({ kind: "remote", path: "/srv/ancestor/AGENTS.md" });
		// Key names /srv/other but cwd claims /srv/a: neither field alone is trusted.
		const mismatched = snapshotWith(["/srv/ancestor/.agents/skills"], ["/srv/ancestor/AGENTS.md"], undefined, "devbox", "/srv/other");
		mismatched.cwd = "/srv/a";
		installSnapshot(mismatched);
		expect(mapVirtualResourcePath(c, DEVBOX, "/srv/ancestor/AGENTS.md", "/srv/a").kind).toBe("error");
	});

	test("one decision fetches the committed snapshot once for roots and files", () => {
		const counter = installCountingSnapshot(snapshotWith(["/srv/ancestor/.agents/skills"], ["/srv/ancestor/AGENTS.md"]));
		expect(mapVirtualResourcePath(cfg(), DEVBOX, "/srv/ancestor/.agents/skills/foo/SKILL.md", "/srv/a")).toEqual({
			kind: "remote",
			path: "/srv/ancestor/.agents/skills/foo/SKILL.md",
		});
		expect(counter.calls).toBe(1);
	});

	test("`..` escapes and sibling-prefix overlaps error", () => {
		const c = cfg();
		installSnapshot(snapshotWith(["/srv/a", "/srv/ancestor/.agents/skills"], ["/srv/ancestor/AGENTS.md"]));
		for (const p of [
			"/srv/a/../secret",
			"/srv/a/../../etc/passwd",
			"/home/joe/pi/../../etc/passwd",
			"../outside",
			"/srv/a-other/x",
			"/home/joe/pi-other/x",
			"/srv/ancestor/.agents/skills/../secret",
		]) {
			expect(mapVirtualResourcePath(c, DEVBOX, p, "/srv/a").kind, p).toBe("error");
		}
	});

	test("the out-of-root error names the host, live cwd and local roots, and never falls back", () => {
		const d = mapVirtualResourcePath(cfg(), DEVBOX, "/etc/hosts", "/srv/a");
		expect(d.kind).toBe("error");
		const message = (d as { message: string }).message;
		for (const needle of ["devbox", '"/etc/hosts"', '"/srv/a"', '"/home/joe/pi"', "/home/joe/.pi/agent"]) {
			expect(message, `message must name ${needle}`).toContain(needle);
		}
	});
});

describe("virtual dispatch from mapPath / resolveLsPath", () => {
	test("legacy policy when no remote mode is active: projectPiDir stays local", () => {
		expect(withRemoteEnv(undefined, () => mapPath(cfg(), DEVBOX, "/home/joe/pi/.pi/settings.json", "/srv/a"))).toEqual({ kind: "local" });
		expect(withRemoteEnv("local", () => mapPath(cfg(), DEVBOX, "/home/joe/pi/.pi/settings.json", "/srv/a"))).toEqual({ kind: "local" });
	});

	test("virtual policy when PI_REMOTE_ENV is non-local with the provider installed", () => {
		installSnapshot(snapshotWith([], []));
		expect(withRemoteEnv("devbox", () => mapPath(cfg(), DEVBOX, "/home/joe/pi/.pi/settings.json", "/srv/a"))).toEqual({
			kind: "remote",
			path: "/srv/a/.pi/settings.json",
		});
		expect(withRemoteEnv("devbox", () => mapPath(cfg(), DEVBOX, "/srv/a/sub", "/srv/a"))).toEqual({ kind: "remote", path: "/srv/a/sub" });
	});

	test("PI_REMOTE_ENV alone, without a provider, keeps the legacy policy", () => {
		// A plain remote session has no committed snapshot: the legacy
		// exception table (project `.pi` local) must keep serving `ls`.
		expect(withRemoteEnv("devbox", () => mapPath(cfg(), DEVBOX, "/home/joe/pi/.pi/settings.json", "/srv/a"))).toEqual({ kind: "local" });
	});

	test("withPendingRemoteTarget activates the virtual policy and clears in finally", async () => {
		await withPendingRemoteTarget({ host: "devbox", cwd: "/srv/pending" }, async () => {
			expect(mapPath(cfg(), DEVBOX, "/home/joe/pi/.pi/settings.json", "/srv/a")).toEqual({ kind: "remote", path: "/srv/a/.pi/settings.json" });
			// The pending target's cwd is the fallback when the caller supplies no base.
			expect(mapPath(cfg(), DEVBOX, "src/a.ts", "")).toEqual({ kind: "remote", path: "/srv/pending/src/a.ts" });
		});
		// After the callback, the legacy policy is back.
		expect(mapPath(cfg(), DEVBOX, "/home/joe/pi/.pi/settings.json", "/srv/a")).toEqual({ kind: "local" });
		await expect(
			withPendingRemoteTarget({ host: "devbox", cwd: "/srv/pending" }, async () => {
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		expect(mapPath(cfg(), DEVBOX, "/home/joe/pi/.pi/settings.json", "/srv/a")).toEqual({ kind: "local" });
	});

	test("the pending fallback applies only to the pending host", async () => {
		await withPendingRemoteTarget({ host: "devbox", cwd: "/srv/pending" }, async () => {
			expect(mapPath(cfg(), DEVBOX, "src/a.ts", "")).toEqual({ kind: "remote", path: "/srv/pending/src/a.ts" });
			// Another host must not inherit the pending cwd: with no base it has no live cwd.
			expect(mapPath(cfg(), PRODBOX, "src/a.ts", "").kind).toBe("error");
			// An explicit base for another host still wins, as before.
			expect(mapPath(cfg(), PRODBOX, "src/a.ts", "/srv/prod")).toEqual({ kind: "remote", path: "/srv/prod/src/a.ts" });
		});
	});

	test("concurrent same-host pending targets keep their own cwd", async () => {
		let releaseA: () => void = () => {};
		let releaseB: () => void = () => {};
		const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
		const gateB = new Promise<void>((resolve) => { releaseB = resolve; });
		const a = withPendingRemoteTarget({ host: "devbox", cwd: "/srv/a-pending" }, async () => {
			expect(mapPath(cfg(), DEVBOX, "src/x.ts", "")).toEqual({ kind: "remote", path: "/srv/a-pending/src/x.ts" });
			await gateA;
			return "a";
		});
		const b = withPendingRemoteTarget({ host: "devbox", cwd: "/srv/b-pending" }, async () => {
			expect(mapPath(cfg(), DEVBOX, "src/x.ts", "")).toEqual({ kind: "remote", path: "/srv/b-pending/src/x.ts" });
			await gateB;
			// B is still in flight after A finished: its target must survive A's exit.
			expect(mapPath(cfg(), DEVBOX, "src/x.ts", "")).toEqual({ kind: "remote", path: "/srv/b-pending/src/x.ts" });
			return "b";
		});
		releaseA();
		await expect(a).resolves.toBe("a");
		releaseB();
		await expect(b).resolves.toBe("b");
		expect(mapPath(cfg(), DEVBOX, "/home/joe/pi/.pi/settings.json", "/srv/a")).toEqual({ kind: "local" });
	});

	test("resolveLsPath dispatches virtually only in remote mode with the provider installed", () => {
		expect(withRemoteEnv(undefined, () => resolveLsPath(cfg(), DEVBOX, "/home/joe/pi/.pi", undefined, "/srv/a", "/home/u"))).toEqual({
			kind: "local",
			path: "/home/joe/pi/.pi",
		});
		// PI_REMOTE_ENV alone, no provider: still the legacy local exception.
		expect(withRemoteEnv("devbox", () => resolveLsPath(cfg(), DEVBOX, "/home/joe/pi/.pi", undefined, "/srv/a", "/home/u"))).toEqual({
			kind: "local",
			path: "/home/joe/pi/.pi",
		});
		installSnapshot(snapshotWith([], []));
		expect(withRemoteEnv("devbox", () => resolveLsPath(cfg(), DEVBOX, "/home/joe/pi/.pi", undefined, "/srv/a", "/home/u"))).toEqual({
			kind: "remote",
			path: "/srv/a/.pi",
		});
	});

	test("resolveLsPath joins under a committed root outside the live cwd and rejects escapes from it", () => {
		installSnapshot(snapshotWith(["/srv/ancestor/.agents/skills"], ["/srv/ancestor/AGENTS.md"]));
		// Absolute path under the committed root resolves as remote.
		expect(withRemoteEnv("devbox", () => resolveLsPath(cfg(), DEVBOX, "/srv/ancestor/.agents/skills/foo", undefined, "/srv/a", "/home/u"))).toEqual({
			kind: "remote",
			path: "/srv/ancestor/.agents/skills/foo",
		});
		// A relative join onto a committed-root base stays remote while inside it.
		expect(withRemoteEnv("devbox", () => resolveLsPath(cfg(), DEVBOX, "foo", "/srv/ancestor/.agents/skills", "/srv/a", "/home/u"))).toEqual({
			kind: "remote",
			path: "/srv/ancestor/.agents/skills/foo",
		});
		// Joining back out of the committed root (and out of the live cwd) escapes.
		expect(withRemoteEnv("devbox", () => resolveLsPath(cfg(), DEVBOX, "../secret", "/srv/ancestor/.agents/skills", "/srv/a", "/home/u")).kind).toBe("error");
		expect(withRemoteEnv("devbox", () => resolveLsPath(cfg(), DEVBOX, "../../secret", "/srv/ancestor/.agents/skills", "/srv/a", "/home/u")).kind).toBe("error");
		// Live-cwd joins keep working, and escapes from the live cwd still error.
		expect(withRemoteEnv("devbox", () => resolveLsPath(cfg(), DEVBOX, "sub", "/srv/a", "/srv/a", "/home/u"))).toEqual({
			kind: "remote",
			path: "/srv/a/sub",
		});
		expect(withRemoteEnv("devbox", () => resolveLsPath(cfg(), DEVBOX, "../../etc/passwd", "/srv/a", "/srv/a", "/home/u")).kind).toBe("error");
	});
});

// ── Fake-tunnel harness (mirrors lib/remote-tunnel.test.ts) ─────────────────

interface FakeChild extends EventEmitter {
	stdin: EventEmitter & { written: Buffer[]; write(b: string | Uint8Array): boolean; end(b?: string | Uint8Array): void };
	stdout: EventEmitter;
	stderr: EventEmitter;
	pid: number;
	stdinEnded: boolean;
}

let pidCounter = 1;

function fakeChild(): FakeChild {
	const child = new EventEmitter() as FakeChild;
	const emit = child.emit.bind(child);
	child.emit = (event: string | symbol, ...args: unknown[]): boolean => {
		const result = emit(event, ...args);
		if (event === "exit") emit("close", ...args);
		return result;
	};
	const stdin = new EventEmitter() as FakeChild["stdin"];
	stdin.written = [];
	stdin.write = (b: string | Uint8Array): boolean => {
		stdin.written.push(Buffer.from(b as Uint8Array));
		return true;
	};
	stdin.end = (): void => {
		child.stdinEnded = true;
		setTimeout(() => child.emit("exit", 0, null), 1);
	};
	child.stdin = stdin;
	child.stdout = new EventEmitter();
	child.stderr = new EventEmitter();
	Object.assign(child.stdout, { readable: true });
	Object.assign(child.stderr, { readable: true });
	child.pid = 400_000 + pidCounter++;
	child.stdinEnded = false;
	return child;
}

function writtenFrames(child: FakeChild): Frame[] {
	return Buffer.concat(child.stdin.written)
		.toString("utf8")
		.split("\n")
		.filter((l) => l.length > 0)
		.map((l) => JSON.parse(l) as Frame);
}

function reply(child: FakeChild, frame: Frame): void {
	child.stdout.emit("data", Buffer.from(JSON.stringify(frame) + "\n", "utf8"));
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

interface Harness {
	root: string;
	agentDir: string;
	projDir: string;
	rustDir: string;
	binFile: string;
	statesDir: string;
	serve: Map<string, FakeChild[]>;
	mux: { args: string[]; child: FakeChild }[];
	muxExits: number[];
	muxStderrs: string[];
	cleanup(): void;
}

const DESIGN = {
	default: "dev",
	hosts: {
		dev: { remote: "user@devhost", remoteCwd: "/srv/a" },
		prod: { remote: "user@prodhost", remoteCwd: "/opt/a" },
	},
};

function makeHarness(): Harness {
	const root = mkdtempSync(join(tmpdir(), "remote-resource-policy-"));
	const agentDir = join(root, "agent");
	const projDir = join(root, "proj");
	const rustDir = join(root, "rust");
	const binFile = join(root, "bin", "pi-remote-agent");
	const statesDir = join(root, "states");
	mkdirSync(statesDir, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(projDir, { recursive: true });
	mkdirSync(join(rustDir, "src"), { recursive: true });
	mkdirSync(join(root, "bin"), { recursive: true });
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ remoteAgent: DESIGN }));
	writeFileSync(join(rustDir, "Cargo.toml"), "[package]\n");
	writeFileSync(join(rustDir, "src", "main.rs"), "fn main() {}\n");
	writeFileSync(binFile, "PREBUILT-BIN");

	const harness: Harness = {
		root,
		agentDir,
		projDir,
		rustDir,
		binFile,
		statesDir,
		serve: new Map(),
		mux: [],
		muxExits: [],
		muxStderrs: [],
		cleanup: () => {},
	};

	const spawn = (command: string, args: string[], _options: SpawnOptions): FakeChild => {
		const child = fakeChild();
		if (command !== "ssh") throw new Error(`fake spawn: unexpected command ${command}`);
		const remote = args.at(-2)!;
		const commandLine = args.at(-1)!;
		if (commandLine === `${REMOTE_BINARY} serve`) {
			const list = harness.serve.get(remote) ?? [];
			list.push(child);
			harness.serve.set(remote, list);
			const write = child.stdin.write.bind(child.stdin);
			child.stdin.write = (b: string | Uint8Array): boolean => {
				write(b);
				for (const line of Buffer.from(b as Uint8Array).toString("utf8").split("\n")) {
					if (!line) continue;
					const frame = JSON.parse(line) as { id: number; op?: string };
					if (frame.op === "ping") {
						reply(child, { id: frame.id, type: "result", protocol: PROTOCOL_VERSION, version: AGENT_VERSION, user: "u", home: "/home/u", cwd: "/srv/a", pid: 77 } as Frame);
					} else if (frame.op === "cwd") {
						reply(child, { id: frame.id, type: "result", cwd: frame.set ?? "/srv/a" } as unknown as Frame);
					}
				}
				return true;
			};
			return child;
		}
		// A ControlMaster `-O check` (and `-O start`) never establishes a
		// master in the fake: exit 1, so `ensureMaster` starts the master
		// (consuming `muxExits`) instead of trusting a phantom one.
		if (args.includes("-O")) {
			setTimeout(() => child.emit("exit", 1, null), 1);
			return child;
		}
		harness.mux.push({ args, child });
		setTimeout(() => {
			if (harness.muxStderrs.length > 0) child.stderr.emit("data", Buffer.from(harness.muxStderrs.shift()!));
			if (commandLine === `${REMOTE_BINARY} --version`) child.stdout.emit("data", Buffer.from(`${EXPECTED_VERSION_LINE}\n`));
			child.emit("exit", harness.muxExits.length > 0 ? harness.muxExits.shift()! : 0, null);
		}, 1);
		return child;
	};

	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	setTunnelDepsForTesting({
		spawn: spawn as unknown as (c: string, a: string[], o: SpawnOptions) => never,
		cwd: projDir,
		rustDir,
		binFile,
		logFile: join(root, "pi-remote.log"),
		statesDir,
	});
	harness.cleanup = () => {
		setTunnelDepsForTesting(undefined);
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		rmSync(root, { recursive: true, force: true });
	};
	return harness;
}

let harness: Harness | undefined;

async function startReady(h: Harness): Promise<void> {
	await startAll(() => {});
	void h;
}

function serveOf(remote: string): FakeChild {
	const list = harness!.serve.get(remote)!;
	expect(list).toBeTruthy();
	return list[list.length - 1]!;
}

/** Drive one `readFile` frame through the fake serve child and reply with `content`. */
async function readExact(ops: ReturnType<typeof opsFor>, serve: FakeChild, p: string, content: string): Promise<string> {
	const pending = ops.readFile(p);
	await tick();
	const frame = writtenFrames(serve).filter((f) => f.op === "read_file").at(-1)! as { id: number; path: string };
	expect(frame.path).toBe(p);
	reply(serve, { id: frame.id, type: "result", data: encodeB64(content), size: content.length });
	return (await pending).toString("utf8");
}

afterEach(async () => {
	if (harness) {
		await stopAll().catch(() => {});
		harness.cleanup();
		harness = undefined;
	}
});

describe("withRemoteDiscoveryAllowance through buildOps", () => {
	test("exact ancestor files and .agents/skills traversal succeed during the allowance and fail after it", async () => {
		harness = makeHarness();
		await startReady(harness);
		const ops = opsFor("dev");
		const serve = serveOf("user@devhost");

		await withRemoteDiscoveryAllowance(
			"dev",
			{ exact: ["/srv/a/AGENTS.md", "/srv/a/.git/config"], skillRoots: ["/srv/a/.agents/skills"] },
			async (allowExact) => {
				// Exact ancestor AGENTS.md: gate bypasses mapPath, frame carries the remote path.
				const read = ops.readFile("/srv/a/AGENTS.md");
				await tick();
				const readFrame = writtenFrames(serve).find((f) => f.op === "read_file") as { id: number; path: string };
				expect(readFrame.path).toBe("/srv/a/AGENTS.md");
				reply(serve, { id: readFrame.id, type: "result", data: encodeB64("agents"), size: 6 });
				expect((await read).toString("utf8")).toBe("agents");

				// .git metadata is exact-allowed the same way.
				const git = ops.readFile("/srv/a/.git/config");
				await tick();
				const gitFrame = writtenFrames(serve).filter((f) => f.op === "read_file").at(-1)! as { id: number; path: string };
				expect(gitFrame.path).toBe("/srv/a/.git/config");
				reply(serve, { id: gitFrame.id, type: "result", data: encodeB64("git"), size: 3 });
				await expect(git).resolves.toBeDefined();

				// Directory traversal: classified readdir, then register every child before I/O.
				const entries = ops.readdir({ kind: "remote", path: "/srv/a/.agents/skills" });
				await tick();
				const readdirFrame = writtenFrames(serve).find((f) => f.op === "readdir") as { id: number; path: string };
				expect(readdirFrame.path).toBe("/srv/a/.agents/skills");
				reply(serve, { id: readdirFrame.id, type: "result", entries: [{ name: "foo", isDir: true }] });
				const listed = await entries;
				expect(listed).toEqual([{ name: "foo", isDir: true }]);
				allowExact("/srv/a/.agents/skills/foo");
				const stat = ops.stat("/srv/a/.agents/skills/foo");
				await tick();
				const statFrame = writtenFrames(serve).find((f) => f.op === "stat") as { id: number; path: string };
				expect(statFrame.path).toBe("/srv/a/.agents/skills/foo");
				reply(serve, { id: statFrame.id, type: "result", ino: 1, size: 0, mtimeMs: 0, ctimeMs: 0, isDir: true });
				await expect(stat).resolves.toMatchObject({ isDir: true });

				// The skill root itself is enumeration-only: isDirectory probes, readFile does not.
				const dirCheck = ops.isDirectory("/srv/a/.agents/skills");
				await tick();
				const dirFrame = writtenFrames(serve).filter((f) => f.op === "stat").at(-1)! as { id: number; path: string };
				expect(dirFrame.path).toBe("/srv/a/.agents/skills");
				reply(serve, { id: dirFrame.id, type: "result", ino: 1, size: 0, mtimeMs: 0, ctimeMs: 0, isDir: true });
				await expect(dirCheck).resolves.toBe(true);
				await expect(ops.readFile("/srv/a/.agents/skills")).rejects.toThrow();
			},
		);

		// After success the allowance is gone.
		await expect(ops.readFile("/srv/a/AGENTS.md")).rejects.toThrow(/outside the roots/);
	});

	test("arbitrary ancestor, sibling-prefix, and `..` escapes fail even during the allowance", async () => {
		harness = makeHarness();
		await startReady(harness);
		const ops = opsFor("dev");
		await withRemoteDiscoveryAllowance("dev", { exact: ["/srv/a/AGENTS.md"] }, async () => {
			await expect(ops.readFile("/srv/ancestor/secret.md")).rejects.toThrow();
			await expect(ops.readFile("/srv/a-other/AGENTS.md")).rejects.toThrow();
			await expect(ops.readFile("/srv/a/../secret")).rejects.toThrow();
			await expect(ops.readFile("/srv/a/AGENTS.md/../secret")).rejects.toThrow();
			await expect(ops.stat("/srv/ancestor/.agents/skills")).rejects.toThrow();
		});
	});

	test("the allowance is host-scoped: another host's ops do not see it", async () => {
		harness = makeHarness();
		await startReady(harness);
		await withRemoteDiscoveryAllowance("dev", { exact: ["/srv/a/AGENTS.md"] }, async () => {
			await expect(opsFor("prod").readFile("/srv/a/AGENTS.md")).rejects.toThrow();
		});
	});

	test("a rejecting callback still clears the allowance", async () => {
		harness = makeHarness();
		await startReady(harness);
		const ops = opsFor("dev");
		await expect(
			withRemoteDiscoveryAllowance("dev", { exact: ["/srv/a/AGENTS.md"] }, async () => {
				throw new Error("discovery failed");
			}),
		).rejects.toThrow("discovery failed");
		await expect(ops.readFile("/srv/a/AGENTS.md")).rejects.toThrow(/outside the roots/);
	});

	test("the exact allowance is read-only: writeFile/mkdir/exec through it do not bypass mapPath", async () => {
		harness = makeHarness();
		await startReady(harness);
		const ops = opsFor("dev");
		const serve = serveOf("user@devhost");
		await withRemoteDiscoveryAllowance("dev", { exact: ["/srv/ancestor/AGENTS.md"] }, async () => {
			// Read-only discovery still rides the tunnel on the exact path.
			expect(await readExact(ops, serve, "/srv/ancestor/AGENTS.md", "agents")).toBe("agents");
			// Mutating ops fall through to mapPath, which rejects the ancestor path.
			await expect(ops.writeFile("/srv/ancestor/AGENTS.md", "changed")).rejects.toThrow(/outside the roots/);
			await expect(ops.mkdir("/srv/ancestor/AGENTS.md")).rejects.toThrow(/outside the roots/);
			await expect(ops.exec({ command: "ls", cwd: "/srv/ancestor/AGENTS.md", onData: () => {} })).rejects.toThrow(/outside the roots/);
		});
	});

	test("the allowance bypasses the virtual policy only while it is active", async () => {
		harness = makeHarness();
		await startReady(harness);
		const ops = opsFor("dev");
		const serve = serveOf("user@devhost");
		await withPendingRemoteTarget({ host: "dev", cwd: "/srv/pending" }, async () => {
			await withRemoteDiscoveryAllowance("dev", { exact: ["/srv/ancestor/AGENTS.md"] }, async () => {
				expect(await readExact(ops, serve, "/srv/ancestor/AGENTS.md", "agents")).toBe("agents");
			});
			// Allowance gone, pending (virtual) policy still active: the same
			// read now fails with the virtual grammar, not the legacy one.
			await expect(ops.readFile("/srv/ancestor/AGENTS.md")).rejects.toThrow(/virtual remote-resource roots/);
		});
		// Outside the pending target, the legacy policy is back.
		await expect(ops.readFile("/srv/ancestor/AGENTS.md")).rejects.toThrow(/outside the roots/);
	});

	test("concurrent same-host allowances keep their own exact sets", async () => {
		harness = makeHarness();
		await startReady(harness);
		const ops = opsFor("dev");
		const serve = serveOf("user@devhost");
		let releaseA: () => void = () => {};
		let releaseB: () => void = () => {};
		let signalA: () => void = () => {};
		let signalB: () => void = () => {};
		const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
		const gateB = new Promise<void>((resolve) => { releaseB = resolve; });
		const readyA = new Promise<void>((resolve) => { signalA = resolve; });
		const readyB = new Promise<void>((resolve) => { signalB = resolve; });
		const a = withRemoteDiscoveryAllowance("dev", { exact: ["/srv/ancestor/A.md"] }, async () => {
			expect(await readExact(ops, serve, "/srv/ancestor/A.md", "a1")).toBe("a1");
			signalA();
			await gateA;
			return "a";
		});
		await readyA;
		const b = withRemoteDiscoveryAllowance("dev", { exact: ["/srv/ancestor/B.md"] }, async () => {
			expect(await readExact(ops, serve, "/srv/ancestor/B.md", "b1")).toBe("b1");
			// A only allows its own exact path; B's set must not leak into A.
			signalB();
			await gateB;
			// B is still in flight after A finished: its allowance must survive A's exit.
			expect(await readExact(ops, serve, "/srv/ancestor/B.md", "b2")).toBe("b2");
			return "b";
		});
		await readyB;
		releaseA();
		await expect(a).resolves.toBe("a");
		releaseB();
		await expect(b).resolves.toBe("b");
	});
});

describe("ensureReady and preserveReady", () => {
	test("ensureReady starts a tunnel, returns ready ops, and does not reinstall once ready", async () => {
		harness = makeHarness();
		const ops = await ensureReady("dev");
		expect(tunnelStates().find((s) => s.name === "dev")!.state).toBe("ready");
		expect(harness.serve.get("user@devhost")).toHaveLength(1);
		// Ready ops actually work (ping over the serve child).
		await expect(ops.ping()).resolves.toBeUndefined();
		const again = await ensureReady("dev");
		expect(harness.serve.get("user@devhost")).toHaveLength(1);
		expect(again.host).toBe("dev");
	});

	test("concurrent ensureReady calls share one install and both resolve", async () => {
		harness = makeHarness();
		const [first, second] = await Promise.all([ensureReady("dev"), ensureReady("dev")]);
		expect(first.host).toBe("dev");
		expect(second.host).toBe("dev");
		expect(harness.serve.get("user@devhost")).toHaveLength(1);
		expect(tunnelStates().find((s) => s.name === "dev")!.state).toBe("ready");
	});

	test("ensureReady initializes deps.statesDir before any startAll and publishes under it", async () => {
		harness = makeHarness();
		setTunnelDepsForTesting({ statesDir: undefined });
		await ensureReady("dev");
		const file = join(tunnelStatesDir(), `${process.pid}.json`);
		expect(existsSync(file)).toBe(true);
		expect(JSON.parse(readFileSync(file, "utf8")).states.map((s: { state: string }) => s.state)).toContain("ready");
	});

	test("ensureReady throws the tunnelUnavailable grammar when the install fails, with no local fallback", async () => {
		harness = makeHarness();
		harness.muxExits = [255];
		harness.muxStderrs = ["Permission denied (publickey).\n"];
		await expect(ensureReady("dev")).rejects.toThrow(/^tunnel unavailable for host "dev": /);
		expect(tunnelStates().find((s) => s.name === "dev")!.state).toBe("down");
	});

	test("startAll({ preserveReady: true }) skips a ready tunnel with a live child", async () => {
		harness = makeHarness();
		await startReady(harness);
		const first = serveOf("user@devhost");
		await startAll(() => {}, { preserveReady: true });
		expect(harness.serve.get("user@devhost")).toHaveLength(1);
		expect(first.stdinEnded).toBe(false);
		expect(tunnelStates().find((s) => s.name === "dev")!.state).toBe("ready");
		// Without preserveReady a second startAll reinstalls (existing behaviour).
		await startAll(() => {});
		expect(harness.serve.get("user@devhost")).toHaveLength(2);
	});

	test("startAll({ preserveReady: true }) still installs hosts that are not ready", async () => {
		harness = makeHarness();
		await startAll(() => {}, { preserveReady: true });
		expect(tunnelStates().every((s) => s.state === "ready")).toBe(true);
		expect(harness.serve.get("user@devhost")).toHaveLength(1);
	});
});
