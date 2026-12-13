/**
 * Settings shape, host routing, path policy, ssh argv, staleness, ownership.
 *
 * The design's two-host JSON (spec §Extension, "Config") is the fixture —
 * Review Focus 1 (agent dir + project `.pi` stay local) and Review Focus 2
 * (any other out-of-root path is a loud error naming host/path/localCwd/
 * remoteCwd and both allowed roots) are pinned as written, because no later
 * task's happy path exercises them. The probe findings pin the ownership
 * side: package-owned names are lost, not won — `checkOwnership` reads the
 * winner's description and names the incumbent's `sourceInfo.path`.
 *
 * Run from the repo root: `bun test agent/extensions/lib/remote-config.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { SENTINEL } from "./remote-protocol.js";
import {
	LOCAL_SEARCH_NAMES,
	REMOTE_BINARY,
	checkOwnership,
	controlPathFor,
	fileKey,
	hostsPromptSection,
	isLocalBinaryStale,
	mapPath,
	parseRemoteAgent,
	pruneLocalSearchTools,
	pushCommandFor,
	readRemoteConfig,
	resolveHost,
	sshArgs,
	statusLineText,
	versionLineMatches,
	type RemoteConfig,
	type RemoteHostConfig,
	type ToolInfoLike,
} from "./remote-config.js";
test("the settings schema requires remoteCwd (the code already rejects a missing value)", () => {
	const schemaPath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "schemas", "pi-settings.schema.json");
	const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
		allOf?: Array<{ properties?: Record<string, unknown> }>;
	};
	const branch = schema.allOf?.[1]?.properties as
		| { remoteAgent?: { properties?: { hosts?: { additionalProperties?: { required?: string[] } } } } }
		| undefined;
	const required = branch?.remoteAgent?.properties?.hosts?.additionalProperties?.required ?? [];
	expect(required).toContain("remote");
	expect(required).toContain("remoteCwd");
});


/** The design's exact JSON, parsed against a fixed world. */
const DESIGN_JSON = {
	default: "dev",
	hosts: {
		dev: { remote: "user@devhost", remoteCwd: "/srv/a" },
		prod: { remote: "user@prodhost", remoteCwd: "/opt/a" },
	},
};

const OPTS = { localCwd: "/home/joe/pi", agentDir: "/home/joe/.pi/agent" };

function cfg(): RemoteConfig {
	const parsed = parseRemoteAgent(DESIGN_JSON, OPTS);
	expect(parsed.config, parsed.problem).toBeDefined();
	return parsed.config!;
}

const DEV: RemoteHostConfig = { name: "dev", remote: "user@devhost", remoteCwd: "/srv/a" };

describe("settings shape", () => {
	test("two-host map: default names the primary, hosts resolved with remoteCwd", () => {
		const c = cfg();
		expect(c.default).toBe("dev");
		expect(c.hosts.dev).toEqual({ name: "dev", remote: "user@devhost", remoteCwd: "/srv/a" });
		expect(c.hosts.prod).toEqual({ name: "prod", remote: "user@prodhost", remoteCwd: "/opt/a" });
		expect(c.localCwd).toBe("/home/joe/pi");
		expect(c.agentDir).toBe("/home/joe/.pi/agent");
		expect(c.projectPiDir).toBe("/home/joe/pi/.pi");
		expect(resolveHost(c)).toEqual({ host: c.hosts.dev });
		expect(resolveHost(c, "prod")).toEqual({ host: c.hosts.prod });
	});

	test("single-host map without default: that host is the primary", () => {
		const parsed = parseRemoteAgent(
			{ hosts: { solo: { remote: "u@solo", remoteCwd: "/x" } } },
			OPTS,
		);
		expect(parsed.problem).toBeUndefined();
		expect(parsed.config!.default).toBe("solo");
	});

	test("absent remoteAgent → { config: undefined } and no problem", () => {
		expect(parseRemoteAgent(undefined, OPTS)).toEqual({ config: undefined });
	});

	test("hosts absent or empty → inert: config undefined, no problem", () => {
		expect(parseRemoteAgent({ default: "dev" }, OPTS)).toEqual({ config: undefined });
		expect(parseRemoteAgent({ hosts: {} }, OPTS)).toEqual({ config: undefined });
		expect(parseRemoteAgent({}, OPTS)).toEqual({ config: undefined });
	});

	test("default naming an unknown host → problem, config undefined", () => {
		const parsed = parseRemoteAgent(
			{ default: "staging", hosts: { dev: { remote: "u@d", remoteCwd: "/x" } } },
			OPTS,
		);
		expect(parsed.config).toBeUndefined();
		expect(parsed.problem).toContain("staging");
	});

	test("remoteCwd not absolute → problem naming the host", () => {
		const parsed = parseRemoteAgent(
			{ hosts: { dev: { remote: "u@d", remoteCwd: "srv/a" } } },
			OPTS,
		);
		expect(parsed.config).toBeUndefined();
		expect(parsed.problem).toContain("dev");
		expect(parsed.problem).toContain("remoteCwd");
	});

	test("remote not 'user@host'-shaped (empty) → problem", () => {
		const parsed = parseRemoteAgent(
			{ hosts: { dev: { remote: "", remoteCwd: "/srv/a" } } },
			OPTS,
		);
		expect(parsed.config).toBeUndefined();
		expect(parsed.problem).toContain("dev");
		expect(parsed.problem).toContain("remote");
		const notShaped = parseRemoteAgent(
			{ hosts: { dev: { remote: "plainhostname", remoteCwd: "/srv/a" } } },
			OPTS,
		);
		expect(notShaped.config).toBeUndefined();
		expect(notShaped.problem).toContain("dev");
	});

	test("project .pi/settings.json replaces the whole remoteAgent key (whole-object replace)", () => {
		const root = mkdtempSync(join(tmpdir(), "remote-config-"));
		const saved = process.env.PI_CODING_AGENT_DIR;
		try {
			// Global file: the design's two-host map.
			mkdirSync(join(root, "agent"), { recursive: true });
			writeFileSync(join(root, "agent", "settings.json"), JSON.stringify({ remoteAgent: DESIGN_JSON }));
			// Project file: one host of its own.
			const project = join(root, "proj");
			mkdirSync(join(project, ".pi"), { recursive: true });
			writeFileSync(
				join(project, ".pi", "settings.json"),
				JSON.stringify({ remoteAgent: { hosts: { solo: { remote: "u@s", remoteCwd: "/p" } } } }),
			);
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

describe("path policy (Review Focus 1 + 2)", () => {
	test("localCwd-relative and absolute-under-localCwd map into the host's remoteCwd", () => {
		const c = cfg();
		expect(mapPath(c, DEV, "src/a.ts")).toEqual({ kind: "remote", path: "/srv/a/src/a.ts" });
		expect(mapPath(c, DEV, "/home/joe/pi/src/a.ts")).toEqual({ kind: "remote", path: "/srv/a/src/a.ts" });
		// prod maps the same local path into ITS remoteCwd.
		expect(mapPath(c, c.hosts.prod, "src/a.ts")).toEqual({ kind: "remote", path: "/opt/a/src/a.ts" });
	});

	test("/home/joe/pi-other is NOT mapped by localCwd /home/joe/pi (separator boundary)", () => {
		const d = mapPath(cfg(), DEV, "/home/joe/pi-other/x.ts");
		expect(d.kind).toBe("error");
	});

	test("the agent dir reads local: <agentDir>/skills/x → { kind: 'local' }", () => {
		expect(mapPath(cfg(), DEV, "/home/joe/.pi/agent/skills/x")).toEqual({ kind: "local" });
		expect(mapPath(cfg(), DEV, "/home/joe/.pi/agent")).toEqual({ kind: "local" });
	});

	test("the project .pi dir reads local: <cwd>/.pi/settings.json → { kind: 'local' }", () => {
		expect(mapPath(cfg(), DEV, "/home/joe/pi/.pi/settings.json")).toEqual({ kind: "local" });
	});

	test("localCwd itself maps to remoteCwd, not to remoteCwd + '/'", () => {
		expect(mapPath(cfg(), DEV, "/home/joe/pi")).toEqual({ kind: "remote", path: "/srv/a" });
		expect(mapPath(cfg(), DEV, ".")).toEqual({ kind: "remote", path: "/srv/a" });
	});

	test("/etc/hosts → kind:error naming host, the path, localCwd, remoteCwd and both allowed roots", () => {
		const d = mapPath(cfg(), DEV, "/etc/hosts");
		expect(d.kind).toBe("error");
		const message = (d as { message: string }).message;
		for (const needle of [
			"dev", // the host
			'"/etc/hosts"', // the path
			'"/home/joe/pi"', // localCwd
			'"/srv/a"', // remoteCwd
			'"/home/joe/.pi/agent"', // allowed root: the agent dir
		]) {
			expect(message, `message must name ${needle}`).toContain(needle);
		}
	});

	test("the out-of-root message names the two things the caller can do: work under localCwd, or add the host's remoteCwd", () => {
		const message = (mapPath(cfg(), DEV, "/home/joe/other/x") as { message: string }).message;
		expect(message).toMatch(/work under .*\/home\/joe\/pi/);
		expect(message).toMatch(/add .*remoteCwd .*"\/srv\/a"/);
	});

	test("fileKey: 'dev::/srv/a/f.txt' ≠ 'prod::/srv/a/f.txt'; local mode returns the path unchanged", () => {
		const c = cfg();
		expect(fileKey(DEV, "/srv/a/f.txt")).toBe("dev::/srv/a/f.txt");
		expect(fileKey(c.hosts.prod, "/srv/a/f.txt")).toBe("prod::/srv/a/f.txt");
		expect(fileKey(DEV, "/srv/a/f.txt")).not.toBe(fileKey(c.hosts.prod, "/srv/a/f.txt"));
		expect(fileKey(undefined, "/home/joe/pi/x")).toBe("/home/joe/pi/x");
	});
});

describe("ssh argv, staleness, ownership", () => {
	test("sshArgs carries ControlMaster=auto, ControlPath, ControlPersist=1800, BatchMode=yes, ServerAliveInterval=30", () => {
		const controlPath = "/tmp/pi-remote-1000-abcd1234.sock";
		const args = sshArgs(DEV, "serve", { controlPath, remoteCommand: `${REMOTE_BINARY} serve` });
		const joined = args.join(" ");
		expect(joined).toContain("-o ControlMaster=auto");
		expect(joined).toContain(`-o ControlPath=${controlPath}`);
		expect(joined).toContain("-o ControlPersist=1800");
		expect(joined).toContain("-o BatchMode=yes");
		expect(joined).toContain("-o ServerAliveInterval=30");
		expect(joined).toContain("-o ServerAliveCountMax=3");
		expect(args.at(-2)).toBe("user@devhost");
		expect(args.at(-1)).toBe(`${REMOTE_BINARY} serve`);
		// control mode: master only, no command.
		const control = sshArgs(DEV, "control", { controlPath });
		expect(control).toContain("-N");
		expect(control.at(-1)).toBe("user@devhost");
		// mux mode: one-shot command, and no stdin-file argv pair: `-n` is an
		// ssh FLAG (stdin from /dev/null, takes no argument), so a bare file
		// path there parses as the destination hostname. The push's bytes ride
		// stdin — the tunnel's runTool pipes them — so sshArgs never sees the
		// file and emits no `-n`; the host stays the destination.
		const mux = sshArgs(DEV, "mux", { controlPath, remoteCommand: "true" });
		expect(mux).not.toContain("-n");
		expect(mux.at(-2)).toBe("user@devhost");
		expect(mux.at(-1)).toBe("true");
	});

	test("controlPathFor hashes the remote (the ssh target), not the host name (W5)", () => {
		const a = controlPathFor({ name: "dev", remote: "user@devhost", remoteCwd: "/srv/a" });
		expect(a).toBe(controlPathFor({ name: "dev", remote: "user@devhost", remoteCwd: "/srv/a" })); // deterministic: no pid, no randomness
		expect(a).toMatch(/^\/tmp\/pi-remote-\d+-[0-9a-f]{8}\.sock$/);
		expect(Buffer.byteLength(a, "utf8")).toBeLessThan(104);
		// Same name, different remote → a different socket (W5's wrong-host case).
		expect(controlPathFor({ name: "dev", remote: "user@otherhost", remoteCwd: "/srv/a" })).not.toBe(a);
		// Different name, same remote → one master (the ssh target is the identity).
		expect(controlPathFor({ name: "staging", remote: "user@devhost", remoteCwd: "/srv/a" })).toBe(a);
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
			{ name: "ls", winner: "(not registered)" },
		]);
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

	test("hostsPromptSection lists every host as name user@host:/cwd and marks the default", () => {
		const section = hostsPromptSection(cfg());
		expect(section).toContain("dev user@devhost:/srv/a");
		expect(section).toContain("prod user@prodhost:/opt/a");
		expect(section).toMatch(/dev[^\n]*\(default\)/);
		expect(section).not.toMatch(/prod[^\n]*\(default\)/);
	});

	test("statusLineText is 'remote: dev user@devhost:/srv/a · prod user@prodhost:/opt/a' shape, with down hosts marked", () => {
		const c = cfg();
		const ready = statusLineText(c, [
			{ name: "dev", state: "ready" },
			{ name: "prod", state: "ready" },
		]);
		expect(ready).toBe("remote: dev user@devhost:/srv/a · prod user@prodhost:/opt/a");
		const down = statusLineText(c, [
			{ name: "dev", state: "ready" },
			{ name: "prod", state: "down", detail: "connection refused" },
		]);
		expect(down).toContain("prod user@prodhost:/opt/a");
		expect(down).toMatch(/prod[^\n]*down/);
		expect(down.startsWith("remote: dev user@devhost:/srv/a · ")).toBe(true);
	});
});
