#!/usr/bin/env bun
/**
 * pi-web spike 5b — the detached runtime on the Windows host (blocking risk).
 *
 *     bun  scripts/pi-web-probe-runtime.ts
 *     node scripts/pi-web-probe-runtime.ts   (run with --experimental-strip-types on node)
 *
 * The daemon is a long-lived, detached bun process. This answers the three
 * questions step 5b asks, and nothing else:
 *
 *   1. Which JS runtimes are on the host PATH, and what are their identities?
 *   2. Can this process open a `node:net` named pipe at all (the daemon's whole
 *      transport depends on it)?
 *   3. Is `process.execPath` usable as a JS runner? On Windows `pi` is a
 *      standalone .exe (root AGENTS.md › NOTES; agent/extensions/lib/runtime.ts
 *      has `runningCompiled()`/`piExecutable()` for exactly this), so a daemon
 *      restarted by a scheduler must NOT be spawned as `pi script.ts`.
 *
 * Exit 0 = a runtime + spawn argv exist for the daemon. Exit 1 = refuse to start
 * and print why (the plan's stated fallback, which the owner must be told about).
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";

/** The named pipe herdr injects; the daemon's transport. */
function probeNamedPipe(): Promise<string> {
	const envPath = process.env.HERDR_SOCKET_PATH;
	if (!envPath) return Promise.resolve("skipped (HERDR_SOCKET_PATH not set — run from a herdr pane)");
	const pipeName = `\\\\.\\pipe\\${envPath}`;
	return new Promise<string>((resolve) => {
		const sock = net.connect(pipeName);
		const done = (msg: string) => {
			sock.destroy();
			resolve(msg);
		};
		const timer = setTimeout(() => done("FAIL (no reply within 5 s)"), 5_000);
		sock.once("connect", () => {
			sock.write(JSON.stringify({ id: "rt-1", method: "session.snapshot", params: {} }) + "\n");
		});
		sock.on("data", (chunk: Buffer) => {
			clearTimeout(timer);
			const line = chunk.toString("utf8").split("\n")[0] ?? "";
			try {
				const parsed = JSON.parse(line) as { result?: { snapshot?: { protocol?: number } } };
				done(`OK — snapshot over \\\\.\\pipe\\<HERDR_SOCKET_PATH>, protocol ${parsed.result?.snapshot?.protocol ?? "?"}`);
			} catch {
				done(`FAIL (unparseable reply: ${line.slice(0, 60)})`);
			}
		});
		sock.once("error", (e: NodeJS.ErrnoException) => {
			clearTimeout(timer);
			done(`FAIL (${e.code ?? e.message})`);
		});
	});
}

/** Print a runtime identity, resolving "which binary is the process host". */
function reportIdentity(): void {
	console.log(`runtime      : ${process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`}`);
	console.log(`execPath     : ${process.execPath}`);
	console.log(`platform     : ${process.platform} ${process.arch}`);
	console.log(`argv         : ${JSON.stringify(process.argv.slice(1))}`);
}

/** Does `process.execPath` run a JS file when invoked directly? */
function probeExecPathRunsJs(): string {
	const script = `${process.env.TEMP ?? "/tmp"}${process.platform === "win32" ? "\\" : "/"}pi-web-runtime-probe.mjs`;
	fs.writeFileSync(script, 'console.log("JS-RUNNER-OK");\n');
	try {
		const out = execFileSync(process.execPath, [script], { encoding: "utf8", timeout: 20_000 });
		return out.includes("JS-RUNNER-OK") ? "YES — execPath runs a .mjs directly" : `NO — odd output: ${out.slice(0, 80)}`;
	} catch (e) {
		const ex = e as NodeJS.ErrnoException & { stderr?: string };
		return `NO — ${ex.code ?? ex.message}${ex.stderr ? ` (${ex.stderr.trim().split("\n")[0].slice(0, 90)})` : ""}`;
	} finally {
		try {
			fs.unlinkSync(script);
		} catch {
			/* best effort */
		}
	}
}

/** The critical arm: `pi.exe` is a standalone executable, not a JS runner, so a
 *  scheduler-restarted daemon must never be spawned as `pi script.ts`. */
function probePiExeRunsJs(): string {
	const script = `${process.env.TEMP ?? "/tmp"}${process.platform === "win32" ? "\\" : "/"}pi-web-runtime-probe-pi.mjs`;
	fs.writeFileSync(script, 'console.log("JS-RUNNER-OK");\n');
	try {
		const out = execFileSync("pi", [script], { encoding: "utf8", timeout: 30_000 });
		return out.includes("JS-RUNNER-OK") ? "YES — pi runs a .mjs directly" : `NO — pi treated it as its own argv (output: ${out.trim().slice(0, 60) || "quiet"})`;
	} catch (e) {
		const ex = e as NodeJS.ErrnoException & { stderr?: string };
		return `NO — ${ex.code ?? ex.message}${ex.stderr ? ` (${ex.stderr.trim().split("\n")[0].slice(0, 90)})` : ""}`;
	} finally {
		try {
			fs.unlinkSync(script);
		} catch {
			/* best effort */
		}
	}
}

/** The version strings a scheduler-restarted daemon can rely on from PATH. */
function probePathRuntimes(): string[] {
	const lines: string[] = [];
	for (const [label, args] of [
		["bun", ["--version"]],
		["node", ["--version"]],
		["pi", ["--version"]],
	] as const) {
		try {
			const which = execFileSync(process.platform === "win32" ? "where" : "which", [label], { encoding: "utf8", timeout: 15_000 })
				.trim()
				.split("\n")[0];
			const version = execFileSync(label, args, { encoding: "utf8", timeout: 15_000 }).trim().split("\n")[0];
			lines.push(`${label.padEnd(5)} → ${version}   [${which}]`);
		} catch {
			lines.push(`${label.padEnd(5)} → NOT on PATH`);
		}
	}
	return lines;
}

async function main(): Promise<void> {
	reportIdentity();
	console.log(`\n-- runtimes on PATH --\n${probePathRuntimes().map((l) => `  ${l}`).join("\n")}`);
	const pipeResult = await probeNamedPipe();
	console.log(`\n-- node:net named pipe --\n  ${pipeResult}`);
	console.log(`\n-- process.execPath as a JS runner --\n  ${probeExecPathRunsJs()}`);
	console.log(`\n-- pi (the .exe a scheduler would reach for) as a JS runner --\n  ${probePiExeRunsJs()}`);

	const isBun = Boolean(process.versions.bun);
	const pipeOk = pipeResult.startsWith("OK");
	console.log(`
-- decision --
  ${isBun
		? `runtime: bun. Spawn argv for the detached daemon:
    [process.execPath, "<abs path>\\scripts\\pi-web\\daemon.ts"]
    (NOT the pi .exe: on win32 pi is a standalone executable and cannot exec a .ts entry.)`
		: `runtime: node. Spawn argv:
    [process.execPath, "--experimental-strip-types", "<abs path>/scripts/pi-web/daemon.ts"]`}
  ${pipeOk ? "named-pipe transport: available in this runtime." : "named-pipe transport: UNAVAILABLE — the daemon must fall back to the herdr CLI verb surface."}
`);
	if (!isBun && !pipeOk) {
		console.error("REFUSE TO START: no bun and no named-pipe transport in this runtime.");
		process.exit(1);
	}
}

await main();
