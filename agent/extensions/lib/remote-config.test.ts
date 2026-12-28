/**
 * Settings shape, host routing, path policy over the LIVE cwd, ssh argv,
 * staleness, ownership.
 *
 * The list shape is the plan's Task 4: `["joseph@devbox", "ops:s3cr3t@prodbox"]`
 * — the first element is the primary, the host part names the host (`-2`/`-3`
 * on collision), and `user:password@host` splits at the first `:` into the
 * password. The legacy map (`{ hosts: { dev: { remote, remoteCwd } } }`) is
 * still read: `remoteCwd` becomes the SEED cwd (decision 1: MIGRATE — a silent
 * drop would write every file to the ssh login dir). mapPath maps into the
 * target's LIVE cwd (the caller supplies it — two bases, two paths) and its
 * out-of-root message names the live cwd + the cd remedy. trackCwd reads the
 * command text the way a shell would (`lib/shell-tokens.ts`): last cd wins,
 * no-arg/`~` → home, `-`/`$VAR`/`$(…)`/backticks/brace → untracked, a subshell
 * segment is not a move. sshArgs auth: key = byte-identical to the original;
 * password = no BatchMode + the three auth options; the password rides neither
 * the argv nor the env keys (askpassEnv).
 *
 * Run from the repo root: `bun test agent/extensions/lib/remote-config.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { SENTINEL } from "./remote-protocol.js";
import {
	LOCAL_SEARCH_NAMES,
	REMOTE_BINARY,
	askpassEnv,
	checkOwnership,
	controlPathFor,
	fileKey,
	hostsPromptSection,
	isLocalBinaryStale,
	isValidRemoteHome,
	mapPath,
	parseRemoteAgent,
	parseTarget,
	pruneLocalSearchTools,
	pushCommandFor,
	readRemoteConfig,
	resolveHost,
	resolveLsPath,
	restoreLocalSearchTools,
	sshArgs,
	statusLineText,
	trackCwd,
	versionLineMatches,
	type RemoteConfig,
	type RemoteHostConfig,
	type ToolInfoLike,
} from "./remote-config.js";

test("the settings schema admits the list shape: no outer type, the array branch reachable (W5)", () => {
	const schemaPath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "schemas", "pi-settings.schema.json");
	const raw = readFileSync(schemaPath, "utf8");
	const schema = JSON.parse(raw) as {
		allOf?: Array<{ properties?: Record<string, unknown> }>;
	};
	const branch = schema.allOf?.[1]?.properties as { remoteAgent?: Record<string, unknown> } | undefined;
	const node = branch?.remoteAgent;
	// The outer node must NOT declare "type": "object" — that EXCLUDES arrays and
	// makes the list branch unreachable: a valid list config failed validation
	// (W5). The anyOf's array branch is the list shape's door.
	expect(node?.type).toBeUndefined();
	const shapes = (node?.anyOf ?? []) as Array<{ type?: string; items?: { type?: string } }>;
	const arrayBranch = shapes.find((s) => s.type === "array");
	expect(arrayBranch, "the array branch must be reachable").toBeDefined();
	// A list config validates: every element is a string (the branch's items).
	expect(arrayBranch!.items?.type).toBe("string");
	// One description, and it is the list-era one: the stale duplicate said
	// "default: `default`" / "Without `hosts`" — the deleted map shape.
	expect(String(node?.description)).toContain("the first element");
	expect(raw).not.toContain("default: `default`");
});

/** The plan's Task 4 list: first = primary, `user:password@host` splits. */
const LIST: string[] = ["joseph@devbox", "ops:s3cr3t@prodbox"];

const OPTS = { localCwd: "/home/joe/pi", agentDir: "/home/joe/.pi/agent" };

function cfg(): RemoteConfig {
	const parsed = parseRemoteAgent(LIST, OPTS);
	expect(parsed.config, parsed.problem).toBeDefined();
	return parsed.config!;
}

const DEVBOX: RemoteHostConfig = { name: "devbox", target: "joseph@devbox" };

describe("settings shape (the list + the legacy migrate)", () => {
	test("the list shape: host-part names, first element primary, password split", () => {
		const c = cfg();
		expect(c.default).toBe("devbox");
		expect(c.hosts.devbox).toEqual({ name: "devbox", target: "joseph@devbox" });
		expect(c.hosts.prodbox).toEqual({ name: "prodbox", target: "ops@prodbox", password: "s3cr3t" });
		expect(c.localCwd).toBe("/home/joe/pi");
		expect(c.agentDir).toBe("/home/joe/.pi/agent");
	expect(c.projectPiDir).toBe(join("/home/joe/pi", ".pi"));
		expect(resolveHost(c)).toEqual({ host: c.hosts.devbox });
		expect(resolveHost(c, "prodbox")).toEqual({ host: c.hosts.prodbox });
	});

	test("parseTarget splits at the last @, the local part at the first :", () => {
		expect(parseTarget("joseph@devbox")).toEqual({ name: "devbox", target: "joseph@devbox" });
		expect(parseTarget("ops:s3cr3t@prodbox")).toEqual({ name: "prodbox", target: "ops@prodbox", password: "s3cr3t" });
		// An empty password is an empty string, not undefined.
		expect(parseTarget("ops:@prodbox")).toEqual({ name: "prodbox", target: "ops@prodbox", password: "" });
		expect(parseTarget("noshape").problem).toContain("noshape");
	});


	test("a malformed target is a problem, not a target (C1)", () => {
		// The target rides ssh's argv in OPTION position: a leading `-` is consumed
		// by ssh's getopt as an option — `-oProxyCommand=touch /tmp/pwned@host`
		// yields a target ssh execs LOCALLY, automatically at session_start. The
		// same string reaches the askpass pair's filename (`askpass-<name>.sh`)
		// and the generated script unquoted, so `..` walks out of the states dir
		// and metachars ride the shell. REMOTE_SHAPE gates every one of them.
		const bad = [
			"-oProxyCommand=touch /tmp/pwned@host",
			"user@../../home/joseph/.ssh/authorized_keys",
			"user@host; rm -rf /",
			"user name@host",
			"a@b@c",
			"-x@host",
		];
		for (const raw of bad) {
			const parsed = parseTarget(raw);
			expect("problem" in parsed, `expected a problem for ${JSON.stringify(raw)}`).toBe(true);
			if ("problem" in parsed) expect(parsed.problem).toContain("user@host");
		}
		// And the list shape refuses the element too (parseRemoteAgent's door).
		expect(parseRemoteAgent(["-oProxyCommand=touch /tmp/pwned@host"], OPTS).problem).toContain("-oProxyCommand");
		// A well-formed target still parses: the gate is the shape, not the string.
		expect(parseTarget("joseph@dev-box_1")).toEqual({ name: "dev-box_1", target: "joseph@dev-box_1" });
	});
	test("a name collision suffices -2 (decision 4: host-part names)", () => {
		const parsed = parseRemoteAgent(["a@box", "b@box"], OPTS);
		expect(parsed.problem).toBeUndefined();
		expect(Object.keys(parsed.config!.hosts)).toEqual(["box", "box-2"]);
		expect(parsed.config!.hosts["box-2"].target).toBe("b@box");
		// A third: -3.
		const third = parseRemoteAgent(["a@box", "b@box", "c@box"], OPTS);
		expect(Object.keys(third.config!.hosts)).toEqual(["box", "box-2", "box-3"]);
	});

	test("absent or empty → inert: config undefined, no problem", () => {
		expect(parseRemoteAgent(undefined, OPTS)).toEqual({ config: undefined });
		expect(parseRemoteAgent([], OPTS)).toEqual({ config: undefined });
		expect(parseRemoteAgent([""], OPTS).problem).toBeDefined(); // one empty element is malformed
	});

	test("the legacy map migrates: remoteCwd is the seed cwd (decision 1)", () => {
		const parsed = parseRemoteAgent({ hosts: { dev: { remote: "user@devhost", remoteCwd: "/srv/a" } } }, OPTS);
		expect(parsed.problem).toBeUndefined();
		expect(parsed.config!.default).toBe("dev");
		expect(parsed.config!.hosts.dev).toEqual({ name: "dev", target: "user@devhost" });
		expect(parsed.config!.seedCwds?.dev).toBe("/srv/a");
	});

	test("default naming an unknown host → problem, config undefined (legacy map)", () => {
		const parsed = parseRemoteAgent({ default: "staging", hosts: { dev: { remote: "u@d", remoteCwd: "/x" } } }, OPTS);
		expect(parsed.config).toBeUndefined();
		expect(parsed.problem).toContain("staging");
	});

	test("remote not 'user@host'-shaped → problem naming the element", () => {
		const parsed = parseRemoteAgent(["plainhostname"], OPTS);
		expect(parsed.config).toBeUndefined();
		expect(parsed.problem).toContain("plainhostname");
	});

	test("project .pi/settings.json replaces the whole remoteAgent key (whole-object replace)", () => {
		const root = mkdtempSync(join(tmpdir(), "remote-config-"));
		const saved = process.env.PI_CODING_AGENT_DIR;
		try {
			// Global file: the legacy two-host map.
			mkdirSync(join(root, "agent"), { recursive: true });
			writeFileSync(join(root, "agent", "settings.json"), JSON.stringify({ remoteAgent: { hosts: { dev: { remote: "user@devhost", remoteCwd: "/srv/a" }, prod: { remote: "user@prodhost", remoteCwd: "/opt/a" } } } }));
			// Project file: one host of its own.
			const project = join(root, "proj");
			mkdirSync(join(project, ".pi"), { recursive: true });
			writeFileSync(join(project, ".pi", "settings.json"), JSON.stringify({ remoteAgent: ["u@solo"] }));
			process.env.PI_CODING_AGENT_DIR = join(root, "agent");
			const read = readRemoteConfig(project);
			expect(read.problem).toBeUndefined();
			expect(read.config!.default).toBe("solo");
			expect(Object.keys(read.config!.hosts)).toEqual(["solo"]); // the global map is gone, not merged
			expect(read.config!.localCwd).toBe(project);
			// And with no project key, the global map is what reads.
			const bare = readRemoteConfig(join(root, "empty"));
			expect(bare.config!.default).toBe("dev");
		} finally {
			if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = saved;
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("path policy over the live cwd (Review Focus 1 + 2)", () => {
	test("two bases → two paths: the live cwd is the map root", () => {
		const c = cfg();
		expect(mapPath(c, DEVBOX, "src/a.ts", "/srv/a")).toEqual({ kind: "remote", path: "/srv/a/src/a.ts" });
		expect(mapPath(c, DEVBOX, "src/a.ts", "/opt/b")).toEqual({ kind: "remote", path: "/opt/b/src/a.ts" });
		expect(mapPath(c, c.hosts.prodbox, "src/a.ts", "/opt/b")).toEqual({ kind: "remote", path: "/opt/b/src/a.ts" });
	});

	test("the local exceptions stay local: the agent dir and the project .pi", () => {
		const c = cfg();
		expect(mapPath(c, DEVBOX, "/home/joe/.pi/agent/skills/x", "/srv/a")).toEqual({ kind: "local" });
		expect(mapPath(c, DEVBOX, "/home/joe/pi/.pi/settings.json", "/srv/a")).toEqual({ kind: "local" });
	});

	test("localCwd itself maps to the live cwd, not live cwd + '/'", () => {
		expect(mapPath(cfg(), DEVBOX, "/home/joe/pi", "/srv/a")).toEqual({ kind: "remote", path: "/srv/a" });
		expect(mapPath(cfg(), DEVBOX, ".", "/srv/a")).toEqual({ kind: "remote", path: "/srv/a" });
	});

	test("a child named ..data is in-root, not an escape: production mapPath maps it", () => {
		const c = cfg();
		expect(mapPath(c, DEVBOX, "..data", "/srv/a")).toEqual({ kind: "remote", path: "/srv/a/..data" });
		expect(mapPath(c, DEVBOX, "..data-dir", "/srv/a")).toEqual({ kind: "remote", path: "/srv/a/..data-dir" });
		// A real `..` segment still escapes.
		expect(mapPath(c, DEVBOX, "../outside", "/srv/a").kind).toBe("error");
	});

	test("the out-of-root message names the live cwd and the cd remedy", () => {
		// A POSIX absolute ("/etc/hosts") is not out-of-root on Windows:
		// path.resolve drive-relativizes it to C:\etc\hosts. A native
		// absolute path fails the same way on every platform.
		const outside = resolve(tmpdir(), "etc-hosts");
		const d = mapPath(cfg(), DEVBOX, outside, "/srv/a");
		expect(d.kind).toBe("error");
		const message = (d as { message: string }).message;
		for (const needle of ["devbox", JSON.stringify(outside), '"/home/joe/pi"', '"/srv/a"', "/home/joe/.pi/agent", "cd", "Nothing was resolved on any host"]) {
			expect(message, `message must name ${needle}`).toContain(needle);
		}
	});

	test("an unestablished cwd (no base, no home) errors naming the host", () => {
		const d = mapPath(cfg(), DEVBOX, "/etc/hosts", "");
		expect(d.kind).toBe("error");
		expect((d as { message: string }).message).toContain("devbox");
	});

	test("fileKey: 'devbox::/srv/a/f.txt' ≠ 'prodbox::/srv/a/f.txt'; local mode returns the path unchanged", () => {
		const c = cfg();
		expect(fileKey(DEVBOX, "/srv/a/f.txt")).toBe("devbox::/srv/a/f.txt");
		expect(fileKey(c.hosts.prodbox, "/opt/a/f.txt")).toBe("prodbox::/opt/a/f.txt");
		expect(fileKey(DEVBOX, "/srv/a/f.txt")).not.toBe(fileKey(c.hosts.prodbox, "/opt/a/f.txt"));
		expect(fileKey(undefined, "/home/joe/pi/x")).toBe("/home/joe/pi/x");
	});
});

describe("resolveLsPath (ls path classification)", () => {
	const resolve = (raw: string | undefined, ctxCwd: string | undefined, remoteCwd = "/srv/a", remoteHome: string | undefined = "/home/u") =>
		resolveLsPath(cfg(), DEVBOX, raw, ctxCwd, remoteCwd, remoteHome);

	test("absolute paths inside the live remote cwd stay unchanged, including .pi/agent", () => {
		expect(resolve("/srv/a", undefined)).toEqual({ kind: "remote", path: "/srv/a" });
		expect(resolve("/srv/a/sub", undefined)).toEqual({ kind: "remote", path: "/srv/a/sub" });
		expect(resolve("/srv/a/.pi", undefined)).toEqual({ kind: "remote", path: "/srv/a/.pi" });
		expect(resolve("/srv/a/agent", undefined)).toEqual({ kind: "remote", path: "/srv/a/agent" });
		expect(resolve("/srv/a/./sub/../sub", undefined)).toEqual({ kind: "remote", path: "/srv/a/sub" });
	});

	test("absolute localCwd display paths map through mapPath into the live remote cwd", () => {
		expect(resolve("/home/joe/pi/sub", undefined)).toEqual({ kind: "remote", path: "/srv/a/sub" });
		expect(resolve("/home/joe/pi", undefined)).toEqual({ kind: "remote", path: "/srv/a" });
		expect(resolve("/home/joe/pi/./sub/../sub", undefined)).toEqual({ kind: "remote", path: "/srv/a/sub" });
	});

	test("explicit local config roots win first, even with no remote cwd", () => {
		expect(resolve("/home/joe/pi/.pi", undefined)).toEqual({ kind: "local", path: "/home/joe/pi/.pi" });
		expect(resolve("/home/joe/pi/.pi/settings.json", undefined)).toEqual({ kind: "local", path: "/home/joe/pi/.pi/settings.json" });
		expect(resolve("/home/joe/.pi/agent", undefined)).toEqual({ kind: "local", path: "/home/joe/.pi/agent" });
		expect(resolve("/home/joe/.pi/agent/skills/x", "", "")).toEqual({ kind: "local", path: "/home/joe/.pi/agent/skills/x" });
		expect(resolve("/home/joe/pi/.pi", undefined, "")).toEqual({ kind: "local", path: "/home/joe/pi/.pi" });
	});

	test("other absolute paths return the loud outside-roots error", () => {
		const d = resolve("/etc/hosts", undefined);
		expect(d.kind).toBe("error");
		expect((d as { message: string }).message).toContain("devbox");
		expect((d as { message: string }).message).toContain("/etc/hosts");
		expect((d as { message: string }).message).toContain("outside the roots");
		expect(resolve("/srv/other", undefined).kind).toBe("error");
	});

	test("relative paths against a remote ctx.cwd stay remote, including .pi/agent", () => {
		expect(resolve(".pi", "/srv/a/sub")).toEqual({ kind: "remote", path: "/srv/a/sub/.pi" });
		expect(resolve("agent", "/srv/a/sub")).toEqual({ kind: "remote", path: "/srv/a/sub/agent" });
		expect(resolve(".", "/srv/a/sub")).toEqual({ kind: "remote", path: "/srv/a/sub" });
		expect(resolve("sub2/../.pi", "/srv/a/sub")).toEqual({ kind: "remote", path: "/srv/a/sub/.pi" });
		expect(resolve("..", "/srv/a/sub")).toEqual({ kind: "remote", path: "/srv/a" });
	});

	test("relative paths against a local-display ctx.cwd join in the remote namespace, never rerunning the local exception", () => {
		expect(resolve(".pi", "/home/joe/pi/sub")).toEqual({ kind: "remote", path: "/srv/a/sub/.pi" });
		expect(resolve("agent", "/home/joe/pi/sub")).toEqual({ kind: "remote", path: "/srv/a/sub/agent" });
		expect(resolve(".pi", "/home/joe/pi")).toEqual({ kind: "remote", path: "/srv/a/.pi" });
		expect(resolve(".pi", "sub")).toEqual({ kind: "remote", path: "/srv/a/sub/.pi" });
		expect(resolve("agent", "sub")).toEqual({ kind: "remote", path: "/srv/a/sub/agent" });
		expect(resolve("../.pi", "sub")).toEqual({ kind: "remote", path: "/srv/a/.pi" });
	});

	test("absent ctx.cwd resolves relative paths against the live remote cwd", () => {
		expect(resolve(".pi", undefined)).toEqual({ kind: "remote", path: "/srv/a/.pi" });
		expect(resolve("agent", undefined)).toEqual({ kind: "remote", path: "/srv/a/agent" });
		expect(resolve(undefined, undefined)).toEqual({ kind: "remote", path: "/srv/a" });
	});

	test("absolute and relative ctx.cwd inside a local exception stay local", () => {
		expect(resolve("settings.json", "/home/joe/pi/.pi")).toEqual({ kind: "local", path: "/home/joe/pi/.pi/settings.json" });
		expect(resolve(".", "/home/joe/pi/.pi")).toEqual({ kind: "local", path: "/home/joe/pi/.pi" });
		expect(resolve("settings.json", ".pi")).toEqual({ kind: "local", path: "/home/joe/pi/.pi/settings.json" });
		expect(resolve("skills", "/home/joe/.pi/agent")).toEqual({ kind: "local", path: "/home/joe/.pi/agent/skills" });
	});

	test("unrelated ctx.cwd values error instead of guessing a namespace", () => {
		expect(resolve(".pi", "/srv/other").kind).toBe("error");
		expect(resolve(".pi", "/home/joe/other").kind).toBe("error");
		expect(resolve("x", "/etc/hosts").kind).toBe("error");
	});

	test(".. escapes the selected base loudly", () => {
		expect(resolve("..", "/srv/a").kind).toBe("error");
		expect(resolve("../..", "/srv/a/sub").kind).toBe("error");
		expect(resolve("..", undefined).kind).toBe("error");
		expect(resolve("..", "/home/joe/pi/.pi").kind).toBe("error");
		expect(resolve("../..", "/home/joe/.pi/agent").kind).toBe("error");
		expect(resolve("..", ".pi").kind).toBe("error");
		expect((resolve("..", "/srv/a") as { message: string }).message).toMatch(/escapes/);
	});

	test("@, Unicode spaces, and no trimming of the raw path", () => {
		expect(resolve("@sub", undefined)).toEqual({ kind: "remote", path: "/srv/a/sub" });
		expect(resolve("@.pi", "/srv/a/sub")).toEqual({ kind: "remote", path: "/srv/a/sub/.pi" });
		expect(resolve("@/srv/a", undefined)).toEqual({ kind: "remote", path: "/srv/a" });
		expect(resolve("sub\u00a0dir", undefined)).toEqual({ kind: "remote", path: "/srv/a/sub dir" });
		expect(resolve("/srv/a/sub\u3000dir", undefined)).toEqual({ kind: "remote", path: "/srv/a/sub dir" });
		expect(resolve("sub ", undefined)).toEqual({ kind: "remote", path: "/srv/a/sub " });
	});

	test("tilde expands against the remote home, then follows the root table", () => {
		expect(resolve("~", undefined, "/srv/a", "/srv/a")).toEqual({ kind: "remote", path: "/srv/a" });
		expect(resolve("~/sub", undefined, "/srv/a", "/srv/a")).toEqual({ kind: "remote", path: "/srv/a/sub" });
		expect(resolve("~/sub", undefined, "/srv/a", "/home/joe/pi")).toEqual({ kind: "remote", path: "/srv/a/sub" });
		expect(resolve("~/settings.json", undefined, "/srv/a", "/home/joe/pi/.pi")).toEqual({ kind: "local", path: "/home/joe/pi/.pi/settings.json" });
		expect(resolve("~", undefined, "/srv/a", "/home/u").kind).toBe("error");
		expect(resolve("~/x", undefined, "/srv/a", "/home/u").kind).toBe("error");
		expect(resolve("~", undefined, "/srv/a", undefined).kind).toBe("error");
		expect((resolve("~", undefined, "/srv/a", undefined) as { message: string }).message).toContain("devbox");
	});

	test("unset remote cwd errors for remote bases but not local exceptions", () => {
		expect((resolve("/home/joe/pi/sub", undefined, "") as { message: string }).message).toContain("not established");
		expect((resolve(".pi", undefined, "") as { message: string }).message).toContain("not established");
		expect(resolve("/srv/a", undefined, "").kind).toBe("error");
		expect(resolve("x", "/home/joe/pi/.pi", "")).toEqual({ kind: "local", path: "/home/joe/pi/.pi/x" });
	});

	test("overlap: remote-cwd containment wins over localCwd mapping; /srv/other still maps", () => {
		const overlap: RemoteConfig = {
			default: "devbox",
			hosts: { devbox: DEVBOX },
			localCwd: "/srv",
			agentDir: "/home/u/.pi/agent",
			projectPiDir: "/srv/.pi",
		};
		const o = (raw: string | undefined, ctxCwd: string | undefined) => resolveLsPath(overlap, DEVBOX, raw, ctxCwd, "/srv/a", "/home/u");
		expect(o("/srv/a/sub", undefined)).toEqual({ kind: "remote", path: "/srv/a/sub" });
		expect(o("/srv/a", undefined)).toEqual({ kind: "remote", path: "/srv/a" });
		expect(o("/srv/a/.pi", undefined)).toEqual({ kind: "remote", path: "/srv/a/.pi" });
		expect(o("/srv/other", undefined)).toEqual({ kind: "remote", path: "/srv/a/other" });
		expect(o("/srv/.pi", undefined)).toEqual({ kind: "local", path: "/srv/.pi" });
		expect(o("sub", "/srv/a")).toEqual({ kind: "remote", path: "/srv/a/sub" });
	});
	test("file URLs decode before ls classification", () => {
		expect(resolve("file:///srv/a", undefined)).toEqual({ kind: "remote", path: "/srv/a" });
		expect(resolve("file:///srv/a/sub%20dir", undefined)).toEqual({ kind: "remote", path: "/srv/a/sub dir" });
		expect(resolve("file:///home/joe/pi/.pi", undefined)).toEqual({ kind: "local", path: "/home/joe/pi/.pi" });
		const malformed = resolve("file://host/srv", undefined);
		expect(malformed.kind).toBe("error");
		expect((malformed as { message: string }).message).toContain("file URL");
	});

	test("POSIX backslash is a filename character, not an escape separator", () => {
		expect(resolve("/home/joe/.pi/agent/..\\literal", undefined)).toEqual({ kind: "local", path: "/home/joe/.pi/agent/..\\literal" });
		expect(resolve("..\\literal", "/home/joe/.pi/agent")).toEqual({ kind: "local", path: "/home/joe/.pi/agent/..\\literal" });
	});

	test("multiline cached home is rejected instead of mapped", () => {
		const d = resolve("~/settings.json", undefined, "/srv/a", "/home/joe/pi/.pi\n");
		expect(d.kind).toBe("error");
		expect((d as { message: string }).message).toContain("invalid home");
	});

	test("a NUL-bearing cached home is invalid and rejected instead of mapped", () => {
		expect(isValidRemoteHome("/home/joe/pi/.pi\0")).toBe(false);
		expect(isValidRemoteHome("/srv/a")).toBe(true);
		const d = resolve("~/settings.json", undefined, "/srv/a", "/home/joe/pi/.pi\0");
		expect(d.kind).toBe("error");
		expect((d as { message: string }).message).toContain("invalid home");
	});
});

describe("ssh argv, askpass, staleness, ownership", () => {
	test("sshArgs key is byte-identical to the original: ControlMaster, ControlPath, ControlPersist, BatchMode, ServerAlive", () => {
		const controlPath = "/tmp/pi-remote-1000-abcd1234.sock";
		const args = sshArgs(DEVBOX, "serve", { controlPath, remoteCommand: `${REMOTE_BINARY} serve` });
		const joined = args.join(" ");
		expect(joined).toContain("-o ControlMaster=auto");
		expect(joined).toContain(`-o ControlPath=${controlPath}`);
		expect(joined).toContain("-o ControlPersist=1800");
		expect(joined).toContain("-o BatchMode=yes");
		expect(joined).toContain("-o ServerAliveInterval=30");
		expect(joined).toContain("-o ServerAliveCountMax=3");
		expect(args.at(-2)).toBe("joseph@devbox");
		expect(args.at(-1)).toBe(`${REMOTE_BINARY} serve`);
		// No `-n <file>` pair: `-n` is an ssh FLAG (stdin from /dev/null, takes no
		// argument), so a bare file path there parses as the destination hostname.
		const mux = sshArgs(DEVBOX, "mux", { controlPath, remoteCommand: "true" });
		expect(mux).not.toContain("-n");
	});


	test("sshArgs mux:false omits the three ControlMaster options — the direct-ssh fallback (Windows OpenSSH 9.5p2)", () => {
		const controlPath = "/tmp/pi-remote-1000-abcd1234.sock";
		const direct = sshArgs(DEVBOX, "mux", { controlPath, remoteCommand: "true", mux: false });
		const joined = direct.join(" ");
		expect(joined).not.toContain("ControlMaster");
		expect(joined).not.toContain("ControlPath");
		expect(joined).not.toContain("ControlPersist");
		expect(joined).toContain("-o BatchMode=yes");
		expect(joined).toContain("-o ServerAliveInterval=30");
		expect(joined).toContain("-o ServerAliveCountMax=3");
		expect(direct).toContain("-T");
		expect(direct).toContain("--");
		expect(direct.at(-2)).toBe("joseph@devbox");
		expect(direct.at(-1)).toBe("true");
		// The default (no mux field) is byte-identical to before.
		const muxed = sshArgs(DEVBOX, "mux", { controlPath, remoteCommand: "true" });
		const muxedJoined = muxed.join(" ");
		expect(muxedJoined).toContain("-o ControlMaster=auto");
		expect(muxedJoined).toContain(`-o ControlPath=${controlPath}`);
		expect(muxedJoined).toContain("-o ControlPersist=1800");
	});


	test("sshArgs puts `--` before the destination: a target can never be an option (C1)", () => {
		const controlPath = "/tmp/pi-remote-1000-abcd1234.sock";
		const args = sshArgs(DEVBOX, "serve", { controlPath, remoteCommand: `${REMOTE_BINARY} serve` });
		// The belt: options end at `--`, the destination and the command follow.
		// Measured: `ssh -G -- "-oProxyCommand=…"` treats the string as a hostname
		// ("hostname contains invalid characters"), never as an option.
		expect(args.at(-3)).toBe("--");
		expect(args.at(-2)).toBe("joseph@devbox");
		expect(args.at(-1)).toBe(`${REMOTE_BINARY} serve`);
		// Nothing but the destination and the command may follow the `--`.
		expect(args.slice(args.indexOf("--") + 1)).toEqual(["joseph@devbox", `${REMOTE_BINARY} serve`]);
	});
	test("sshArgs password: no BatchMode, the three auth options, the password in neither argv nor env", () => {
		const controlPath = "/tmp/pi-remote-1000-abcd1234.sock";
		const args = sshArgs(DEVBOX, "serve", { controlPath, remoteCommand: `${REMOTE_BINARY} serve`, auth: "password" });
		const joined = args.join(" ");
		expect(joined).toContain("-o ControlMaster=auto");
		expect(joined).not.toContain("-o BatchMode=yes");
		expect(joined).toContain("-o PubkeyAuthentication=no");
		expect(joined).toContain("-o PreferredAuthentications=password");
		expect(joined).toContain("-o NumberOfPasswordPrompts=1");
		expect(joined).not.toContain("s3cr3t"); // the password never rides argv
		const env = askpassEnv(DEVBOX, "/run/user/1000/pi-remote/tunnels");
		expect(env.env.SSH_ASKPASS).toContain("askpass-devbox.sh"); // the pair is named per host (parallel installs)
		expect(env.env.SSH_ASKPASS_REQUIRE).toBe("force");
		expect(env.env.SSH_ASKPASS.startsWith("/run/user/1000/")).toBe(true); // never /tmp
		expect(env.passFile.startsWith("/run/user/1000/")).toBe(true);
		expect(Object.values(env.env).join(" ")).not.toContain("s3cr3t"); // never the env keys
		expect(env.env.SSH_ASKPASS).toBe(env.script);
		expect(env.passFile.endsWith("/.pass-devbox")).toBe(true);
	});

	test("controlPathFor hashes the remote (the ssh target), not the host name (W5)", () => {
		const a = controlPathFor({ name: "devbox", target: "joseph@devbox" });
		expect(a).toBe(controlPathFor({ name: "devbox", target: "joseph@devbox" })); // deterministic: no pid, no randomness
		expect(a).toMatch(/^\/tmp\/pi-remote-\d+-[0-9a-f]{8}\.sock$/);
		expect(Buffer.byteLength(a, "utf8")).toBeLessThan(104);
		// Same name, different remote → a different socket (W5's wrong-host case).
		expect(controlPathFor({ name: "devbox", target: "joseph@otherbox" })).not.toBe(a);
		// Different name, same remote → one master (the ssh target is the identity).
		expect(controlPathFor({ name: "staging", target: "joseph@devbox" })).toBe(a);
	});

	test("pushCommandFor mkdir -p, umask 077, tmp file, chmod +x, mv; no scp", () => {
		const cmd = pushCommandFor(REMOTE_BINARY);
		expect(cmd).toContain("umask 077");
		expect(cmd).toContain("mkdir -p ~/.pi-remote/bin");
		expect(cmd).toContain("cat >");
		expect(cmd).toMatch(/pi-remote-agent[^\s]*\.tmp/); // lands in a tmp file, not the target
		expect(cmd).toContain("chmod +x");
		expect(cmd).toContain("mv");
		expect(cmd).not.toContain("scp");
	});

	test("isLocalBinaryStale: source newer than binary → true; equal/older → false", () => {
		expect(isLocalBinaryStale(2000, 1000)).toBe(true);
		expect(isLocalBinaryStale(1000, 1000)).toBe(false);
		expect(isLocalBinaryStale(500, 1000)).toBe(false);
		expect(isLocalBinaryStale(1000, 0)).toBe(true); // missing binary (mtime 0) is stale
	});

	test("versionLineMatches ignores shell banner noise around the exact line", () => {
		const line = "pi-remote-agent 0.1.0 (protocol 1)";
		expect(versionLineMatches(line, line)).toBe(true);
		expect(versionLineMatches(`\n${line}\n`, line)).toBe(true);
		expect(versionLineMatches(`banner\n${line}`, line)).toBe(true);
		expect(versionLineMatches("pi-remote-agent 0.0.9 (protocol 1)", line)).toBe(false);
		expect(versionLineMatches("", line)).toBe(false);
	});

	test("checkOwnership passes when every owned name's winner carries SENTINEL", () => {
		const names = ["bash", "write", "grep", "find"];
		const tools: ToolInfoLike[] = names.map((n) => ({
			name: n,
			description: `does a thing ${SENTINEL} here`,
			sourceInfo: { path: "/ext/pi-remote/index.ts" },
		}));
		expect(checkOwnership(tools, names)).toEqual({ ok: true, missing: [] });
	});

	test("checkOwnership reports the incumbent's sourceInfo.path for a name it lost", () => {
		const tools: ToolInfoLike[] = [
			{ name: "bash", description: `ok ${SENTINEL}`, sourceInfo: { path: "/ext/pi-remote/index.ts" } },
			{ name: "write", description: "the npm write", sourceInfo: { path: "/npm/pi-better-edit/dist/index.js" } },
			{ name: "grep", description: "the fff grep", sourceInfo: { path: "/npm/opensec-pi-fff/dist/index.js" } },
		];
		const report = checkOwnership(tools, ["bash", "write", "grep", "ls"]);
		expect(report.ok).toBe(false);
		expect(report.missing).toEqual([
			{ name: "write", winner: "/npm/pi-better-edit/dist/index.js" },
			{ name: "grep", winner: "/npm/opensec-pi-fff/dist/index.js" },
		]);
	});

	test("checkOwnership ignores names absent from the tools result — no (not registered) entries", () => {
		const tools: ToolInfoLike[] = [
			{ name: "bash", description: `ok ${SENTINEL}`, sourceInfo: { path: "/ext/pi-remote/index.ts" } },
		];
		expect(checkOwnership(tools, ["bash", "write", "grep", "find", "ls", "read"])).toEqual({ ok: true, missing: [] });
		expect(checkOwnership([], ["bash", "ls"])).toEqual({ ok: true, missing: [] });
	});

	test("checkOwnership reports a present foreign ls with exactly its sourceInfo.path", () => {
		const tools: ToolInfoLike[] = [
			{ name: "bash", description: `ok ${SENTINEL}`, sourceInfo: { path: "/ext/pi-remote/index.ts" } },
			{ name: "ls", description: "the local ls", sourceInfo: { path: "/npm/local-ls/dist/index.js" } },
		];
		expect(checkOwnership(tools, ["bash", "write", "ls"])).toEqual({
			ok: false,
			missing: [{ name: "ls", winner: "/npm/local-ls/dist/index.js" }],
		});
	});

	test("pruneLocalSearchTools keeps grep/find when owned, drops ffgrep/fffind/fff-multi-grep/multi_grep", () => {
		expect(LOCAL_SEARCH_NAMES).toEqual(["grep", "find", "ffgrep", "fffind", "fff-multi-grep", "multi_grep"]);
		const active = ["read", "edit", "bash", "grep", "find", "ffgrep", "fffind", "fff-multi-grep", "multi_grep"];
		expect(pruneLocalSearchTools(active, ["grep", "find"])).toEqual([
			"read",
			"edit",
			"bash",
			"grep",
			"find",
		]);
	});

	test("pruneLocalSearchTools never touches bash, read, edit, todo", () => {
		const active = ["bash", "read", "edit", "todo", "questionnaire"];
		expect(pruneLocalSearchTools(active, [])).toEqual(active);
		expect(pruneLocalSearchTools(active, ["grep", "find"])).toEqual(active);
	});

	test("restoreLocalSearchTools puts the saved search names back — deduped, order kept, bash alone", () => {
		const active = ["bash", "read", "edit", "grep", "find"];
		const saved = ["bash", "read", "edit", "grep", "find", "ffgrep", "fffind", "todo"];
		// The inverse of pruneLocalSearchTools: the saved LOCAL_SEARCH_NAMES return;
		// everything that was never pruned (bash, read, edit, todo) is untouched.
		expect(restoreLocalSearchTools(active, saved)).toEqual(["bash", "read", "edit", "grep", "find", "ffgrep", "fffind"]);
		// Deduped: a name already active is not doubled.
		expect(restoreLocalSearchTools(["bash", "ffgrep"], ["bash", "ffgrep", "fffind"])).toEqual(["bash", "ffgrep", "fffind"]);
		// An empty saved set changes nothing; the prune/restore round trip returns the family.
		expect(restoreLocalSearchTools(active, [])).toEqual(active);
		const pruned = pruneLocalSearchTools(saved, ["grep", "find"]);
		const restored = restoreLocalSearchTools(pruned, saved);
		expect(restored).toContain("ffgrep");
		expect(restored).toContain("fffind");
	});
});

describe("trackCwd (the extension decides the cwd from the command text)", () => {
	test("absolute, relative, ~ and no-arg all move; last cd wins", () => {
		expect(trackCwd("cd /srv/b", "/srv/a", "/home/joe")).toEqual({ kind: "move", cwd: "/srv/b" });
		expect(trackCwd("cd src", "/srv/a", "/home/joe")).toEqual({ kind: "move", cwd: "/srv/a/src" });
		expect(trackCwd("cd ..", "/srv/a", "/home/joe")).toEqual({ kind: "move", cwd: "/srv" });
		expect(trackCwd("cd ~", "/srv/a", "/home/joe")).toEqual({ kind: "move", cwd: "/home/joe" });
		expect(trackCwd("cd", "/srv/a", "/home/joe")).toEqual({ kind: "move", cwd: "/home/joe" });
		expect(trackCwd("echo hi; cd /x; cd /y", "/srv/a", "/home/joe")).toEqual({ kind: "move", cwd: "/y" });
	});

	test("`-`, $VAR, $(…), backticks and a brace are untracked, never a guess", () => {
		expect(trackCwd("cd -", "/srv/a", "/home/joe")!.untracked).toBeTruthy();
		expect(trackCwd("cd $X", "/srv/a", "/home/joe")!.untracked).toBeTruthy();
		expect(trackCwd("cd $(pwd)", "/srv/a", "/home/joe")!.untracked).toBeTruthy();
		expect(trackCwd("cd `pwd`", "/srv/a", "/home/joe")!.untracked).toBeTruthy();
		expect(trackCwd("cd {a,b}", "/srv/a", "/home/joe")!.untracked).toBeTruthy();
		expect(trackCwd("cd /x && echo $Y", "/srv/a", "/home/joe")).toEqual({ kind: "move", cwd: "/x" });
	});

	test("a subshell segment is not a move; a non-cd command is null", () => {
		expect(trackCwd("(cd /x)", "/srv/a", "/home/joe")).toBeNull();
		expect(trackCwd("echo hi", "/srv/a", "/home/joe")).toBeNull();
	});

	test("an unclosed quote is untracked, never a block (the tokenizer's null)", () => {
		expect(trackCwd("cd '/x", "/srv/a", "/home/joe")!.untracked).toBeTruthy();
	});

	test("a `cd` that is not the command word is untracked, never a silent stale mirror (W9)", () => {
		// Control flow, wrappers and `sudo`: the command word is not `cd`, so the
		// old reader skipped the segment and the mirror went stale in silence.
		for (const command of ["if cd /x; then echo hi; fi", "for d in a b; do cd $d; done", "then cd /x", "! cd /x", "builtin cd /x", "sudo cd /x"]) {
			const tracked = trackCwd(command, "/srv/a", "/home/joe");
			expect(tracked, command).not.toEqual({ kind: "move", cwd: expect.any(String) });
			expect(tracked!.kind).toBe("untracked");
		}
		// pushd/popd move the cwd through a mechanism this reader does not model.
		expect(trackCwd("pushd /x", "/srv/a", "/home/joe")!.untracked).toContain("dir stack");
		expect(trackCwd("popd", "/srv/a", "/home/joe")!.untracked).toContain("dir stack");
		// A plain `cd` that IS the command word still moves.
		expect(trackCwd("cd /x", "/srv/a", "/home/joe")).toEqual({ kind: "move", cwd: "/x" });
	});

	test("a backgrounded `&` is not a move: bash runs it in a subshell (W9)", () => {
		expect(trackCwd("cd /x &", "/srv/a", "/home/joe")!.untracked).toContain("background");
		expect(trackCwd("cd /x & wait", "/srv/a", "/home/joe")!.untracked).toContain("background");
		// `&&` is a separator run, not a background: the move stands.
		expect(trackCwd("cd /x && cd /y", "/srv/a", "/home/joe")).toEqual({ kind: "move", cwd: "/y" });
		// A command with no cd and a background is still null (no noisy notice).
		expect(trackCwd("echo a & echo b", "/srv/a", "/home/joe")).toBeNull();
	});

	test("a `cd` in an argument position is not a wrapper: the move stands (W2)", () => {
		// The W9 predicate must ask the command-word walk, not scan for the token:
		// `grep -rn cd src` and `echo cd` are ordinary arguments, and treating them
		// as a wrapper abandoned a legitimate move AND printed a spurious notice.
		expect(trackCwd("cd /x && grep -rn cd src", "/srv/a", "/home/joe")).toEqual({ kind: "move", cwd: "/x" });
		expect(trackCwd("cd /x && echo cd", "/srv/a", "/home/joe")).toEqual({ kind: "move", cwd: "/x" });
		// A command with no cd at all stays silent (null, no notice).
		expect(trackCwd("grep -rn cd src", "/srv/a", "/home/joe")).toBeNull();
		expect(trackCwd("echo cd", "/srv/a", "/home/joe")).toBeNull();
	});

	test("a redirection's `&` is not a background: `2>&1`, `&>` and `|&` keep the move (W3)", () => {
		// hasBareAmpersand saw the `&` of every redirection as a backgrounding
		// control operator, so `cd /x && make 2>&1` abandoned the move.
		for (const command of ["cd /x && make 2>&1", "cd /x && make &> log", "cd /x && make |& tail", "cd /x && make >/dev/null 2>&1"]) {
			expect(trackCwd(command, "/srv/a", "/home/joe"), command).toEqual({ kind: "move", cwd: "/x" });
		}
		// A real background is still a subshell: the move is not the agent's.
		expect(trackCwd("cd /x & make", "/srv/a", "/home/joe")!.untracked).toContain("background");
	});

	test("cd options are resolved or refused — never fabricated into a path (W9)", () => {
		// The first token after `cd` was read as the target: `cd -- /x` became
		// `/srv/a/--`, a path the model never named.
		expect(trackCwd("cd -- /x", "/srv/a", "/home/joe")).toEqual({ kind: "move", cwd: "/x" });
		expect(trackCwd("cd -P /x", "/srv/a", "/home/joe")).toEqual({ kind: "move", cwd: "/x" });
		expect(trackCwd("cd -L /x", "/srv/a", "/home/joe")).toEqual({ kind: "move", cwd: "/x" });
		// An option with no target is bash's bare cd → home.
		expect(trackCwd("cd -P", "/srv/a", "/home/joe")).toEqual({ kind: "move", cwd: "/home/joe" });
		// An option this reader does not model is untracked, not a guess.
		expect(trackCwd("cd -z /x", "/srv/a", "/home/joe")!.kind).toBe("untracked");
		// `--` ends the options: the next token is literal, even if it looks like one.
		expect(trackCwd("cd -- -P", "/srv/a", "/home/joe")).toEqual({ kind: "move", cwd: "/srv/a/-P" });
	});

	test("a target problem never echoes the password (W6)", () => {
		// The shape gate's message carried the raw settings value — including the
		// `user:password@` prefix — into ctx.ui.notify and the logs.
		const badHost = parseRemoteAgent(["ops:s3cr3t@bad host"], OPTS);
		expect(badHost.problem).toBeDefined();
		expect(badHost.problem).not.toContain("s3cr3t");
		expect(badHost.problem).toContain("ops@bad host");
		const noAt = parseRemoteAgent(["ops:s3cr3t"], OPTS);
		expect(noAt.problem).toBeDefined();
		expect(noAt.problem).not.toContain("s3cr3t");
		// parseTarget is public too: the same no-leak rule.
		expect(parseTarget("ops:s3cr3t@bad host")).toHaveProperty("problem");
		expect((parseTarget("ops:s3cr3t@bad host") as { problem: string }).problem).not.toContain("s3cr3t");
	});

	test("legacy map host keys are shape-gated with the same class as the target (C1)", () => {
		const parsed = parseRemoteAgent({ hosts: { "bad name": { remote: "u@d", remoteCwd: "/x" } } }, OPTS);
		expect(parsed.config).toBeUndefined();
		expect(parsed.problem).toContain("remoteAgent.hosts");
	});


	test("a cd the reader cannot resolve is untracked, never a fabricated path", () => {
		// A relative cd with no base would fabricate `/x`.
		expect(trackCwd("cd src", "", "/home/joe")!.untracked).toContain("not established");
		// An absolute cd needs no base.
		expect(trackCwd("cd /x", "", "/home/joe")).toEqual({ kind: "move", cwd: "/x" });
		// Another user's home is not this reader's to resolve.
		expect(trackCwd("cd ~otheruser", "/srv/a", "/home/joe")!.untracked).toContain("~otheruser");
		// A glob is the shell's to expand.
		expect(trackCwd("cd /srv/*", "/srv/a", "/home/joe")!.untracked).toContain("glob");
	});
});

describe("prompt/status over the mirror", () => {
	test("hostsPromptSection leads with the environment headline and reads the cwd mirror", () => {
		const section = hostsPromptSection(cfg(), "local", { devbox: "/home/joseph", prodbox: "/ops" });
		// The first line IS the env module's headline (the every-turn channel's source).
		expect(section.startsWith("Current environment: LOCAL machine (/home/joe/pi)")).toBe(true);
		expect(section).toContain("devbox joseph@devbox:/home/joseph");
		expect(section).toContain("prodbox ops@prodbox:/ops");
		expect(section).toMatch(/devbox[^\n]*\(default\)/);
		expect(section).not.toMatch(/prodbox[^\n]*\(default\)/);
		// A remote environment: the headline names it and its live cwd.
		const remote = hostsPromptSection(cfg(), "devbox", { devbox: "/home/joseph" });
		expect(remote.startsWith("Current environment: REMOTE devbox (joseph@devbox:/home/joseph)")).toBe(true);
	});

	test("statusLineText prefixes the environment token; a down host is marked with its state", () => {
		const c = cfg();
		const ready = statusLineText(c, "local", [
			{ name: "devbox", state: "ready", cwd: "/home/joseph" },
			{ name: "prodbox", state: "ready", cwd: "/ops" },
		]);
		expect(ready).toBe("env: local remote: devbox joseph@devbox:/home/joseph · prodbox ops@prodbox:/ops");
		// A remote environment prefixes its own token.
		const dev = statusLineText(c, "devbox", [{ name: "devbox", state: "ready", cwd: "/home/joseph" }]);
		expect(dev).toBe("env: devbox remote: devbox joseph@devbox:/home/joseph · prodbox ops@prodbox idle");
		const down = statusLineText(c, "local", [
			{ name: "devbox", state: "ready", cwd: "/home/joseph" },
			{ name: "prodbox", state: "down", detail: "connection refused" },
		]);
		expect(down).toContain("prodbox ops@prodbox");
		expect(down).toMatch(/prodbox[^\n]*down/);
	});

	test("a ready host's detail and the prompt's notices surface (W3)", () => {
		const c = cfg();
		// The status line shows a ready host's detail (the refused cwd replay).
		const line = statusLineText(c, "local", [{ name: "devbox", state: "ready", cwd: "/srv/a", detail: "cwd replay refused (/srv/gone)" }]);
		expect(line).toContain("devbox joseph@devbox:/srv/a");
		expect(line).toContain("cwd replay refused");
		// The prompt section carries the notice where the model reads its routing —
		// and the env module's headline carries the CURRENT environment's notice (W3).
		const section = hostsPromptSection(c, "devbox", { devbox: "/srv/a" }, { devbox: "cwd replay refused (/srv/gone)" });
		expect(section).toContain("cwd replay refused (/srv/gone)");
		expect(section.startsWith("Current environment: REMOTE devbox (joseph@devbox:/srv/a) — cwd replay refused (/srv/gone)")).toBe(true);
		// Without a notice the line is unchanged: the existing format stands.
		// Without a detail the ready host renders no mark: the existing format stands.
		const plain = statusLineText(c, "local", [{ name: "devbox", state: "ready", cwd: "/srv/a" }]);
		expect(plain).toContain("devbox joseph@devbox:/srv/a ·");
		expect(plain).not.toContain("(");
	});
});
