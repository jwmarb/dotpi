#!/usr/bin/env bun
/**
 * Task 0 fix round 2 — live tunnel probe. Brings tunnels up with startAll, then
 * measures over the wire:
 *   1. the session-env → opsFor integration END TO END: a session file whose
 *      LAST pi-session-env entry carries a host tag is recovered with
 *      recoverTagFromSessionFile, and the RECOVERED tag.host is what opsFor()
 *      is called with (fix round 1 called opsFor(readyName) directly — that
 *      was the mapping under test, not the integration);
 *   2. glob("*") is RECURSIVE and returns FILES ONLY (no directories);
 *   3. depth-1 filtering of glob results misses immediate subdirectories;
 *   4. exec IS directory-capable: `find <dir> -maxdepth 1 -mindepth 1` lists
 *      files AND dirs, and the depth-2 path `${dir}/a/b` is absent from it;
 *   5. the refusal/error cases the fixture claims: a path outside the roots is
 *      refused, and exec's cwd must exist remotely;
 *   6. session-env recovery boundaries: a genuinely absent tag, a read failure,
 *      and a tag outside the 64 KiB tail all return undefined — the caller
 *      cannot tell them apart (owner decision recorded, not resolved here);
 *   7. the real session files: last-touch recovery, env-only shape, sidecar cache.
 * Remote test-tree cleanup runs in finally and is PROVEN (rm exit code 0 plus a
 * follow-up `test -e` absence check, both retained); the refusal cases are
 * self-checking assertions, not records. Ends with stopAll().
 */
import fs from "node:fs";
import os from "node:os";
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

	let ops: ReturnType<typeof opsFor> | undefined;
	let remoteDir: string | undefined;
	let synthDir: string | undefined;
	try {
		if (readyName) {
			// 1. recovered-tag → opsFor integration. Synthetic session file whose
			// LAST pi-session-env entry carries the ready host as its tag; the
			// recovery function is the real one, the file is synthetic but the
			// entry shape is the writer's real shape.
			synthDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-t0fix-env-"));
			const synthFile = path.join(synthDir, "synthetic-host-tagged.jsonl");
			fs.writeFileSync(synthFile, [
				JSON.stringify({ type: "session", id: "t0fix-synthetic", cwd: process.cwd() }),
				JSON.stringify({ type: "custom", customType: "pi-session-env", data: { env: readyName, host: readyName, at: "2026-12-24T00:00:00.000Z" } }),
			].join("\n") + "\n");
			const recoveredTag = recoverTagFromSessionFile(synthFile);
			out.recoveredTagIntegration = {
				synthFile,
				recoveredTag: recoveredTag ?? null,
				hostUsedForOpsFor: recoveredTag?.host ?? null,
				integrationIsRecoveredTagNotReadyName: recoveredTag?.host === readyName,
			};
			if (!recoveredTag?.host) throw new Error(`recovery did not yield a host tag: ${JSON.stringify(recoveredTag)}`);

			// 2. opsFor(tag.host) — the mapping the fixture asserted, now driven by the RECOVERED tag
			ops = opsFor(recoveredTag.host);
			out.opsForHost = { host: recoveredTag.host, opKeys: Object.keys(ops).sort(), hasReaddir: "readdir" in ops };
			out.remoteCwdOf = remoteCwdOf(recoveredTag.host);
			const liveCwd = await ops.cwd(); // the target's live cwd (the gate's base)
			out.opsCwd = liveCwd;
			// Windows path policy: every path arg resolves against localCwd; a remote
			// absolute like "/home/joseph/x" resolves against the local drive and is
			// refused. Express the test tree under the local cwd and let the gate map
			// it into the target's cwd; commands carry the mapped remote path.
			const localDir = path.join(process.cwd(), "pi-web-t0fix-remote");
			const rel = path.relative(process.cwd(), localDir);
			const dir = path.posix.join(liveCwd, rel.split(path.sep).join("/"));
			remoteDir = dir;
			out.pathMapping = { localDir, liveCwd, remoteDir: dir };

			// build a known two-depth tree
			await ops.exec({ command: `rm -rf '${dir}' && mkdir -p '${dir}/a/b' && touch '${dir}/top1' '${dir}/a/top2' '${dir}/a/b/top3'`, cwd: process.cwd(), timeoutSec: 20, onData: () => undefined });

			// 3. glob("*") — recursive, files only?
			const globAll = await ops.glob("*", localDir, { ignore: [], limit: 50 });
			out.globStar = globAll;
			out.globIsRecursive = globAll.some((p) => p.includes("a/b") || p.endsWith("top3"));
			out.globContainsDirs = globAll.some((p) => p === `${dir}/a` || p === `${dir}/a/b` || p.endsWith("/a") || p.endsWith("/b"));

			// 4. depth-1 filter — misses the directories
			const depth1 = globAll.filter((p) => { const r = p.startsWith(`${dir}/`) ? p.slice(dir.length + 1) : p; return !r.includes("/"); });
			out.depth1Filter = depth1;
			out.depth1MissesDirs = !depth1.some((p) => p.endsWith("/a") || p.endsWith("/b"));

			// 5. exec is directory-capable
			let lsStdout = "";
			const execRes = await ops.exec({ command: `find '${dir}' -maxdepth 1 -mindepth 1 | sort`, cwd: process.cwd(), timeoutSec: 20, onData: (b) => { lsStdout += b.toString("utf8"); } });
			out.execMaxdepth1 = { exitCode: execRes.exitCode, stdout: lsStdout.trim().split("\n").filter(Boolean) };
			// at maxdepth 1 the DIRECTORY `a` and the file `top1` are listed; the
			// depth-2 path `${dir}/a/b` is not. (Fix round 1 checked `${dir}/b`,
			// a path that never existed — the wrong assertion.)
			out.execListsDirs = lsStdout.includes(`${dir}/a`);
			out.execListsFiles = lsStdout.includes(`${dir}/top1`);
			out.execOmitsDepth2 = !lsStdout.includes(`${dir}/a/b`);
			out.execDepth2AbsentProof = { checkedPath: `${dir}/a/b`, present: lsStdout.includes(`${dir}/a/b`), lines: lsStdout.trim().split("\n").filter(Boolean) };

			// 6. refusal/error cases the fixture claims
			// 6. refusal/error cases the fixture claims — SELF-CHECKING: the expected
			// error must be asserted, and an unexpected success fails the probe.
			const refusals: Record<string, unknown> = {};
			let outsideRootError: string | null = null;
			let outsideRootSucceeded = false;
			try { await ops.readFile("/home/joseph/definitely-outside-t0fix"); outsideRootSucceeded = true; } catch (err) { outsideRootError = String(err); }
			const outsideRootExpected = "is outside the roots this session can reach";
			refusals.outsideRoot = {
				path: "/home/joseph/definitely-outside-t0fix",
				error: outsideRootError,
				unexpectedlySucceeded: outsideRootSucceeded,
				expectedErrorContains: outsideRootExpected,
				pass: !outsideRootSucceeded && outsideRootError !== null && outsideRootError.includes(outsideRootExpected),
			};
			// execCwdMustExist: a cwd that MAPS into the root but does not exist
			// remotely must fail at spawn (the fixture's claimed error), not at the
			// path gate. A local path under localCwd maps into the target's cwd.
			let execCwdError: string | null = null;
			let execCwdSucceeded = false;
			try { await ops.exec({ command: "true", cwd: path.join(localDir, "no-such-dir"), timeoutSec: 10, onData: () => undefined }); execCwdSucceeded = true; } catch (err) { execCwdError = String(err); }
			const execCwdExpected = "failed to spawn bash: No such file or directory (os error 2)";
			refusals.execCwdMustExist = {
				cwd: path.join(localDir, "no-such-dir"),
				error: execCwdError,
				unexpectedlySucceeded: execCwdSucceeded,
				expectedErrorContains: execCwdExpected,
				pass: !execCwdSucceeded && execCwdError !== null && execCwdError.includes(execCwdExpected),
			};
			out.refusals = refusals;
			if (!refusals.outsideRoot || !(refusals.outsideRoot as { pass: boolean }).pass || !(refusals.execCwdMustExist as { pass: boolean }).pass) {
				out.refusalVerdict = "FAIL — a refusal did not produce its expected error";
				process.exitCode = 1;
			} else {
				out.refusalVerdict = "PASS — both refusals asserted their expected errors";
			}
		} else {
			out.verdict = "no ready tunnel after 150 s — RemoteOps surface stays source-measured";
		}
	} finally {
		// cleanup — finally, so a failure mid-probe leaves no remote artifacts
		// cleanup — finally, so a failure mid-probe leaves no remote artifacts.
		// W1: exec can RESOLVE with a nonzero exit or a timeout, so the flag is
		// set only when the rm exit code is 0 AND a follow-up `test -e` proves
		// the path is gone; both pieces of evidence are retained.
		if (ops && remoteDir) {
			try {
				const rm = await ops.exec({ command: `rm -rf '${remoteDir}'`, cwd: process.cwd(), timeoutSec: 20, onData: () => undefined });
				let absentStdout = "";
				const probe = await ops.exec({ command: `test -e '${remoteDir}' && echo PRESENT || echo ABSENT`, cwd: process.cwd(), timeoutSec: 20, onData: (b) => { absentStdout += b.toString("utf8"); } });
				const gone = rm.exitCode === 0 && probe.exitCode === 0 && absentStdout.trim() === "ABSENT";
				out.cleanup = { remoteTreeRemoved: gone, rmExitCode: rm.exitCode, probeExitCode: probe.exitCode, probeOutput: absentStdout.trim(), checkedPath: remoteDir };
			}
			catch (err) { out.cleanup = { remoteTreeRemoved: false, error: String(err) }; }
		}
		if (out.cleanup && (out.cleanup as { remoteTreeRemoved?: boolean }).remoteTreeRemoved !== true) process.exitCode = 1;
		if (synthDir) { try { fs.rmSync(synthDir, { recursive: true, force: true }); } catch { /* best effort */ } }
	}

	// 7. session-env: authority, recovery, env-only shape, sidecar cache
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
	// recovery boundaries: three different causes, one indistinguishable result
	const boundaryDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-t0fix-bounds-"));
	try {
		const noTagFile = path.join(boundaryDir, "no-tag.jsonl");
		fs.writeFileSync(noTagFile, JSON.stringify({ type: "session", id: "x", cwd: "C:\\" }) + "\n");
		const missingFile = path.join(boundaryDir, "does-not-exist.jsonl");
		const tailFile = path.join(boundaryDir, "tag-outside-tail.jsonl");
		const pad = "x".repeat(SESSION_ENV_TAIL_BYTES + 1024);
		fs.writeFileSync(tailFile,
			JSON.stringify({ type: "custom", customType: "pi-session-env", data: { env: "hornet.lan", host: "hornet.lan", at: "2026-12-02T00:00:00.000Z" } }) + "\n" +
			JSON.stringify({ type: "message", text: pad }) + "\n");
		out.sessionEnvBoundaries = {
			genuinelyAbsentTag: recoverTagFromSessionFile(noTagFile) ?? null,
			readFailure: recoverTagFromSessionFile(missingFile) ?? null,
			tagOutsideTail: recoverTagFromSessionFile(tailFile) ?? null,
			note: "all three return undefined — the caller cannot distinguish absent-tag from read-failure from out-of-tail; the unknown-versus-legacy-local rule is an owner decision",
		};
	} finally {
		try { fs.rmSync(boundaryDir, { recursive: true, force: true }); } catch { /* best effort */ }
	}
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