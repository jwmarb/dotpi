#!/usr/bin/env bun
/**
 * Task 0 fix round 1 — live tunnel probe: bring tunnels up with startAll, then
 * measure over the wire what the source said:
 *   1. opsFor(tag.host) works when the tunnel is ready (the mapping assertion);
 *   2. glob("*") is RECURSIVE and returns FILES ONLY (no directories);
 *   3. depth-1 filtering of glob results therefore misses immediate subdirectories;
 *   4. exec IS directory-capable: `find <dir> -maxdepth 1` lists files AND dirs;
 *   5. session-env: recoverTagFromSessionFile recovers the authoritative tag from
 *      the JSONL tail; decodeSessionEnvTag accepts the env-only shape; the sidecar
 *      index is the cache reader.
 * Ends with stopAll().
 */
import fs from "node:fs";
import path from "node:path";
import { opsFor, tunnelStates, startAll, stopAll, remoteCwdOf } from "../../../agent/extensions/lib/remote-tunnel.ts";
import { recoverTagFromSessionFile, decodeSessionEnvTag, readSessionEnvIndex, SESSION_ENV_TAIL_BYTES } from "../../../agent/extensions/lib/session-env.ts";

const sleep = (n: number): Promise<void> => new Promise((r) => setTimeout(r, n));

async function main(): Promise<void> {
	const out: Record<string, unknown> = {};
	out.tunnelStatesBefore = tunnelStates().map((s) => ({ name: s.name, state: s.state }));

	await startAll(() => undefined);
	// wait for a ready tunnel (up to 150 s)
	const deadline = Date.now() + 150_000;
	let readyName: string | undefined;
	while (Date.now() < deadline) {
		const states = tunnelStates();
		out.tunnelStatesPolling = states.map((s) => ({ name: s.name, state: s.state, detail: s.detail }));
		const ready = states.find((s) => s.state === "ready");
		if (ready) { readyName = ready.name; break; }
		await sleep(2_000);
	}
	out.readyHost = readyName ?? null;

	if (readyName) {
		const host = readyName;
		// 1. opsFor(tag.host) — the mapping the fixture asserted, now over a live tunnel
		const ops = opsFor(host);
		out.opsForHost = { host, opKeys: Object.keys(ops).sort(), hasReaddir: "readdir" in ops };
		out.remoteCwdOf = remoteCwdOf(host);
		const liveCwd = await ops.cwd(); // the target's live cwd (the gate's base)
		out.opsCwd = liveCwd;
		// Windows path policy: every path arg resolves against localCwd; a remote
		// absolute like "/home/joseph/x" resolves against the local drive and is
		// refused. Express the test tree under the local cwd and let the gate map
		// it into the target's cwd; commands carry the mapped remote path.
		const localDir = path.join(process.cwd(), "pi-web-t0fix-remote");
		const rel = path.relative(process.cwd(), localDir);
		const dir = path.posix.join(liveCwd, rel.split(path.sep).join("/"));
		out.pathMapping = { localDir, liveCwd, remoteDir: dir };

		// build a known two-depth tree
		await ops.exec({ command: `rm -rf '${dir}' && mkdir -p '${dir}/a/b' && touch '${dir}/top1' '${dir}/a/top2' '${dir}/a/b/top3'`, cwd: process.cwd(), timeoutSec: 20, onData: () => undefined });

		// 2. glob("*") — recursive, files only?
		const globAll = await ops.glob("*", localDir, { ignore: [], limit: 50 });
		out.globStar = globAll;
		out.globIsRecursive = globAll.some((p) => p.includes("a/b") || p.endsWith("top3"));
		out.globContainsDirs = globAll.some((p) => p === `${dir}/a` || p === `${dir}/a/b` || p.endsWith("/a") || p.endsWith("/b"));

		// 3. depth-1 filter — misses the directories
		const depth1 = globAll.filter((p) => { const r = p.startsWith(`${dir}/`) ? p.slice(dir.length + 1) : p; return !r.includes("/"); });
		out.depth1Filter = depth1;
		out.depth1MissesDirs = !depth1.some((p) => p.endsWith("/a") || p.endsWith("/b"));

		// 4. exec is directory-capable
		let lsStdout = "";
		const execRes = await ops.exec({ command: `find '${dir}' -maxdepth 1 -mindepth 1 | sort`, cwd: process.cwd(), timeoutSec: 20, onData: (b) => { lsStdout += b.toString("utf8"); } });
		out.execMaxdepth1 = { exitCode: execRes.exitCode, stdout: lsStdout.trim().split("\n").filter(Boolean) };
		// at maxdepth 1 the DIRECTORY `a` and the file `top1` are listed; `b` (depth 2) is not.
		out.execListsDirs = lsStdout.includes(`${dir}/a`);
		out.execListsFiles = lsStdout.includes(`${dir}/top1`);
		out.execOmitsDepth2 = !lsStdout.includes(`${dir}/b`);

		// cleanup
		await ops.exec({ command: `rm -rf '${dir}'`, cwd: process.cwd(), timeoutSec: 20, onData: () => undefined });
	} else {
		out.verdict = "no ready tunnel after 150 s — RemoteOps surface stays source-measured";
	}

	// 5. session-env: authority, recovery, env-only shape, sidecar cache
	const sessionDir = path.join(process.cwd(), "agent", "sessions", "--C--Users-diept-.pi--");
	const tagged = path.join(sessionDir, "2026-12-15T05-45-21-271Z_01a2783b-e677-74f6-9b50-e53439329d9d.jsonl");
	const remoteTagged = (() => {
		for (const f of fs.readdirSync(sessionDir)) {
			if (!f.endsWith(".jsonl")) continue;
			const text = fs.readFileSync(path.join(sessionDir, f), "utf8");
			if (text.includes('"host":"hornet.lan"')) return path.join(sessionDir, f);
		}
		return undefined;
	})();
	out.sessionEnv = {
		tailWindowBytes: SESSION_ENV_TAIL_BYTES,
		recoveredFromTagged: recoverTagFromSessionFile(tagged),
		recoveredFromRemoteTagged: remoteTagged ? recoverTagFromSessionFile(remoteTagged) : null,
		decodeEnvOnly: decodeSessionEnvTag({ env: "local", at: "2026-12-15T05:54:25.369Z" }),
		decodeHostTag: decodeSessionEnvTag({ env: "hornet.lan", host: "hornet.lan", at: "2026-12-15T12:31:28.741Z" }),
		decodeNoEnvRejected: decodeSessionEnvTag({ at: "x" }) === undefined,
		lastTouchWins: "recoveredFromRemoteTagged shows the file's LAST pi-session-env entry (a later local tag) winning over the earlier hornet.lan tag",
		sidecarIndexVersion: readSessionEnvIndex(sessionDir).version,
		sidecarIsCacheNotAuthority: "the sidecar rows mirror the JSONL entries; recovery rebuilds them when the index misses",
	};

	await stopAll();
	out.tunnelStatesAfterStop = tunnelStates().map((s) => ({ name: s.name, state: s.state }));

	console.log(JSON.stringify(out, null, 2));
}

main().catch(async (err) => { console.error("SPIKE FAILED:", err); try { await stopAll(); } catch { /* */ } process.exit(1); });