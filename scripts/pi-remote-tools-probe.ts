#!/usr/bin/env bun
/**
 * In-process tool-surface probe for pi-remote (the half `pi-remote-probe.ts`
 * cannot reach: the extension's registered tools, the `[env …]` stamp, the
 * `set_environment` switch and the routed bash/write/grep/find over a real
 * tunnel to the configured host).
 *
 *     bun scripts/pi-remote-tools-probe.ts
 *
 * Loads `agent/extensions/pi-remote/index.ts` through a fake `pi` object (the
 * shape `pi-remote/env.test.ts` uses), fires `session_start`, joins the real
 * `startAll` against the configured `remoteAgent`, then drives the registered
 * tools against the configured host: host-override bash, `set_environment`
 * move, plain bash routed by the environment, write/grep/find over the wire,
 * and back to local. Prints a PASS/FAIL table; exits non-zero on any FAIL.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

import { OWNED_NAMES, republishStates, startAll, stopAll, tunnelStates } from "../agent/extensions/lib/remote-tunnel.js";
import { resetEnvForTesting as resetEnv } from "../agent/extensions/lib/remote-env.js";
import { readRemoteConfig } from "../agent/extensions/lib/remote-config.js";
import { SENTINEL } from "../agent/extensions/lib/remote-protocol.js";

let failed = 0;
function check(ok: boolean, label: string, detail?: string): void {
	if (!ok) failed += 1;
	const mark = ok ? "PASS" : "FAIL";
	console.log(`[${mark}] ${label}${detail !== undefined && detail !== "" ? ` — ${detail}` : ""}`);
}

interface CapturedTool {
	name: string;
	execute: (
		toolCallId: string,
		params: Record<string, unknown>,
		signal?: undefined,
		onUpdate?: undefined,
		ctx?: unknown,
	) => Promise<unknown>;
}

function textOf(result: unknown): string {
	const r = result as { content?: Array<{ type: string; text?: string }> };
	return (r.content ?? []).map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n");
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
let cleanup: (() => Promise<void>) | undefined;

async function main(): Promise<void> {
	const parsed = readRemoteConfig();
	const cfg = parsed.config;
	if (!cfg) {
		check(false, "config: remoteAgent parses", parsed.problem ?? "not configured");
		return;
	}
	const hostName = cfg.default;
	const repoRoot = cfg.localCwd;

	// The fake pi: every register* capture, the ownership row shape (SENTINEL
	// in the description), a stateful active set, and a real event bus.
	const tools: CapturedTool[] = [];
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const active = { list: ["bash", "read", "edit", "todo", "grep", "find", "ffgrep", "fffind", "fff-multi-grep"] };
	const listeners = new Map<string, Array<(data: unknown) => void>>();
	const statuses: string[] = [];
	const notes: Array<{ text: string; level: string }> = [];
	const events = {
		emit: (channel: string, data: unknown): void => {
			for (const h of listeners.get(channel) ?? []) h(data);
		},
		on: (channel: string, handler: (data: unknown) => void): (() => void) => {
			const list = listeners.get(channel) ?? [];
			listeners.set(channel, list);
			list.push(handler);
			return () => {
				const i = list.indexOf(handler);
				if (i >= 0) list.splice(i, 1);
			};
		},
	};
	const pi = {
		registerTool: (tool: CapturedTool) => {
			tools.push(tool);
		},
		registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
			commands.set(name, def);
		},
		on: (name: string, fn: (event: unknown, ctx: unknown) => void) => {
			handlers.set(name, fn);
		},
		setActiveTools: (next: string[]) => {
			active.list = [...next];
		},
		getActiveTools: () => [...active.list],
		getAllTools: () => OWNED_NAMES.map((name) => ({ name, description: `${SENTINEL} probe`, sourceInfo: { path: "probe" } })),
		events,
	};

	resetEnv();

	const mod = (await import("../agent/extensions/pi-remote/index.js")) as { default: (pi: unknown) => void };
	mod.default(pi);

	const ctx = {
		cwd: repoRoot,
		ui: {
			notify: (text: string, level: string) => notes.push({ text, level }),
			setStatus: (_key: string, text: string) => statuses.push(text),
		},
		sessionManager: { getSessionId: () => "tools-probe", getSessionFile: () => undefined },
	};

	// session_start registers the active-set + kicks startAll; join the real install.
	handlers.get("session_start")?.({}, ctx);
	await startAll(() => {});
	for (let i = 0; i < 300; i++) {
		const row = tunnelStates().find((s) => s.name === hostName);
		if (row?.state === "ready" || row?.state === "down" || row?.state === "refused") break;
		await sleep(100);
	}
	const state = tunnelStates().find((s) => s.name === hostName);
	check(state?.state === "ready", "session_start brings the tunnel ready", `${state?.state}${state?.detail ? ` — ${state.detail}` : ""}`);
	if (state?.state !== "ready") return;

	check(tools.map((t) => t.name).sort().join(",") === ["bash", "find", "grep", "set_environment", "write"].join(","), "routed tools registered", tools.map((t) => t.name).join(", "));
	check(commands.has("remote-env"), "/remote-env command registered");
	check(active.list.includes("bash") && active.list.includes("grep") && active.list.includes("find"), "active set keeps the routed tools", active.list.join(", "));
	// In a LOCAL environment the fff search family is restored; a REMOTE one prunes it.
	check(active.list.includes("ffgrep"), "local environment keeps the saved search family active", active.list.join(", "));

	const tool = (name: string): CapturedTool => {
		const t = tools.find((x) => x.name === name);
		if (!t) throw new Error(`${name} not registered`);
		return t;
	};

	// 1. Per-call host override — never moves the environment.
	const overrideText = textOf(await tool("bash").execute("t1", { command: "uname -n", host: hostName }, undefined, undefined, ctx));
	check(overrideText.includes("hornet") && overrideText.includes(`[env ${hostName} `), "bash with host= runs on the remote and stamps [env host]", overrideText.trim().split("\n").at(-1));

	// 2. set_environment moves the axis.
	const setText = textOf(await tool("set_environment").execute("t2", { environment: hostName }, undefined, undefined, ctx));
	check(setText.startsWith(`Environment → ${hostName}`), "set_environment moves to the host", setText.split("\n")[0]);
	check(active.list.includes("bash") && active.list.includes("grep") && active.list.includes("find"), "remote active set keeps routed tools", active.list.join(", "));
	check(!active.list.some((n) => n === "ffgrep" || n === "fffind"), "remote active set prunes the fff search family", active.list.join(", "));

	// 3. Plain bash now follows the environment (no host param).
	const routedText = textOf(await tool("bash").execute("t3", { command: "uname -n" }, undefined, undefined, ctx));
	check(routedText.includes("hornet") && routedText.includes(`[env ${hostName} `), "bash without host routes to the moved environment", routedText.trim().split("\n").at(-1));

	// 4. write / grep / find over the wire under a fresh remote workdir.
	const workDir = `/tmp/pi-remote-tools-probe-${process.pid}`;
	const mkText = textOf(await tool("bash").execute("t4", { command: `mkdir -p ${workDir} && echo PI_TOOL_MARKER > ${workDir}/seed.txt && echo MADE:${workDir}` }, undefined, undefined, ctx));
	check(mkText.includes(`[env ${hostName} `) && mkText.includes(`MADE:${workDir}`), "bash ran remotely (mkdir workdir)", mkText.trim().split("\n")[0]);
	cleanup = async () => {
		await tool("bash").execute("cleanup", { command: `rm -rf -- ${workDir}`, host: hostName }, undefined, undefined, ctx);
	};
	const moveText = textOf(await tool("set_environment").execute("t5", { environment: hostName, cwd: workDir }, undefined, undefined, ctx));
	check(moveText.includes(workDir), "set_environment with cwd moves the remote cwd", moveText.split("\n")[0]);

	const probeName = `.pi-tools-probe-${process.pid}.txt`;
	const localFile = join(repoRoot, probeName);
	const writeText = textOf(await tool("write").execute("t6", { path: localFile, content: "PI_TOOL_MARKER from write\n" }, undefined, undefined, ctx));
	check(writeText.includes(`[env ${hostName} `), "write over the wire carries the [env] line", writeText.trim().split("\n").at(-1));
	check(!existsSync(localFile), "write landed on the REMOTE (no local file created)", localFile);

	const grepText = textOf(await tool("grep").execute("t7", { pattern: "PI_TOOL_MARKER" }, undefined, undefined, ctx));
	check(grepText.includes("PI_TOOL_MARKER") && grepText.includes(`[env ${hostName} `), "grep over the wire finds the markers", grepText.trim().split("\n").slice(0, 2).join(" | "));

	const findText = textOf(await tool("find").execute("t8", { pattern: "*probe*" }, undefined, undefined, ctx));
	check(findText.includes(probeName) && findText.includes(`[env ${hostName} `), "find over the wire lists the probe file", findText.trim().split("\n").at(-2) ?? findText.trim().split("\n")[0]);

	// 5. Back to local — the environment, the active set and the [env] stamp.
	const backText = textOf(await tool("set_environment").execute("t9", { environment: "local" }, undefined, undefined, ctx));
	check(backText.startsWith("Environment → local"), "set_environment moves back to local", backText.split("\n")[0]);
	check(active.list.includes("ffgrep"), "returning to local restores the saved search family", active.list.join(", "));
	const localText = textOf(await tool("bash").execute("t10", { command: "uname -s" }, undefined, undefined, ctx));
	check(!localText.includes("hornet") && localText.includes("[env local "), "bash without host runs locally again", localText.trim().split("\n").at(-1));

	// 6. Cleanup the remote workdir via a host-override call.
	await cleanup?.();
	cleanup = undefined;

	// 7. The status line recorded the env transitions.
	const lastStatus = statuses.at(-1) ?? "";
	check(lastStatus.includes("env: local"), "status line rendered the environment token", lastStatus);
	republishStates();
	check(notes.every((n) => n.level !== "error" || n.text.includes("REFUSED") === false), "no refusal notified", notes.map((n) => n.text).slice(0, 2).join(" | ") || "(none)");
}

try {
	await main();
} catch (err) {
	check(false, "tools probe threw", err instanceof Error ? err.message : String(err));
} finally {
	try {
		await cleanup?.();
	} catch {
		// best effort
	}
	try {
		await stopAll();
	} catch {
		// best effort
	}
}
console.log(failed === 0 ? "\nALL PASS" : `\n${failed} FAIL`);
process.exit(failed === 0 ? 0 : 1);
