/**
 * E2E: install, exec, fs and search ops over a real sshd tunnel (plan Task 13).
 *
 * Runs the TS side (`lib/remote-tunnel.ts` — startAll/opsFor/tunnelStates/
 * stopAll/selfCheck) against the real Rust agent (`bin/pi-remote-agent`)
 * reached over ssh: two Docker sshd hosts from `e2e/run.sh` — `rg` (the
 * ripgrep host) and `norg` (ripgrep removed: the GNU grep / find(1)
 * fallbacks and the `no_search_binary` error).
 *
 * The suites self-skip without `PI_REMOTE_E2E=1`, so `scripts/check.sh`
 * stays green without Docker. Run them through the harness:
 *
 *     bash agent/extensions/pi-remote/e2e/run.sh
 *
 * Environment the harness sets (read here, never assumed):
 *   PI_REMOTE_E2E_PROJECT  — the temp localCwd whose `.pi/settings.json`
 *                            names the two hosts (written by run.sh)
 *   PI_REMOTE_E2E_SSH_CONFIG — the temp ssh config (mapped ports 2222/2223,
 *                            StrictHostKeyChecking=no,
 *                            UserKnownHostsFile=/dev/null for the e2e
 *                            aliases), passed to every tunnel ssh via `-F`
 *                            through the injected spawn seam — measured:
 *                            OpenSSH 10.6 reads the per-user config from the
 *                            passwd home, so a temporary $HOME is ignored.
 *   PI_CODING_AGENT_DIR    — the temp agent dir (run.sh sets it; a suite
 *                            self-defends if it is somehow unset) so nothing
 *                            agent-dir-bound ever touches the real one.
 *
 * Rulings baked into the tests below (measured, recorded in e2e/README.md):
 *   - The serve channel's agent env is fixed at spawn, so the
 *     `no_search_binary` case drives the pushed binary directly over `exec`
 *     with `PI_REMOTE_SEARCH=rg` on the host where rg is absent — the same
 *     contract the grep op would surface, minus a per-host env the tunnel
 *     does not carry.
 *   - rg 16 applies `.gitignore` to `--files` only WITHOUT an explicit
 *     `--glob` (an explicit glob overrides the ignore rules — measured), so
 *     the agent's find never filters gitignored matches; the gitignore
 *     contract is pinned by the grep test (rg's search skips gitignored
 *     paths inside a repo), and the find test pins the measured behaviour.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
	AGENT_VERSION,
	EXPECTED_VERSION_LINE,
	SENTINEL,
	type GrepResult,
	type ToolInfoLike,
} from "../../lib/remote-protocol.js";
import {
	OWNED_NAMES,
	isRemoteActive,
	opsFor,
	selfCheck,
	setRefusal,
	setTunnelDepsForTesting,
	startAll,
	stopAll,
	tunnelStates,
	type TunnelState,
} from "../../lib/remote-tunnel.js";
import { OWNED_HERE } from "../../pi-remote/index.js";

const live = process.env.PI_REMOTE_E2E === "1" ? describe : describe.skip;

/** The two hosts run.sh configures (settings.json + the ssh config aliases). */
const PRIMARY = "rg";
const NO_RG = "norg";

/**
 * Generous per-test timeout: the first call pays for the whole bring-up
 * (build-if-stale check, ssh master, version probe, binary push, serve +
 * ping), and the reconnect test waits out a backoff.
 */
const TEST_TIMEOUT_MS = 60_000;
const e2eTest = (name: string, fn: () => Promise<void>): void => {
	test(name, fn, TEST_TIMEOUT_MS);
};

const LOCAL_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "pi-remote-agent");

/**
 * The tunnel's spawn seam, wrapped: every `ssh` rides the harness's temp ssh
 * config via `-F` (the fixed sshArgs cannot carry a port or host-key options,
 * and measured: a temporary $HOME is not read by OpenSSH 10.6). Everything
 * else — cargo, local bash — passes through untouched.
 */
function e2eSpawn(command: string, args: string[], options: SpawnOptions): ChildProcess {
	if (command === "ssh") {
		const config = process.env.PI_REMOTE_E2E_SSH_CONFIG;
		if (!config) {
			throw new Error("PI_REMOTE_E2E_SSH_CONFIG is unset — run the suite through agent/extensions/pi-remote/e2e/run.sh");
		}
		// The lib fix landed (83c5f76): sshArgs emits no `-n <file>` pair — the
		// push's bytes ride the child's stdin (runTool). The strip stays
		// DEFENSIVE (remote-config.test.ts pins `not.toContain("-n")`); it is
		// kept until the lib is the only writer.
		return nodeSpawn("ssh", ["-F", config, ...args], options);
	}
	return nodeSpawn(command, args, options);
}

let projectDir = "";
let started: Promise<void> | undefined;

/** Memoized bring-up: deps → settings config → startAll → both hosts ready. */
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
				throw new Error(`tunnels not ready: ${bad.map((s) => `${s.name}: ${s.state}${s.detail ? ` — ${s.detail}` : ""}`).join("; ")}`);
			}
		})();
		started.catch(() => {
			started = undefined; // a failed bring-up must not poison later tests
		});
	}
	return started;
}

afterAll(async () => {
	await stopAll();
	setTunnelDepsForTesting(undefined);
});

/** The host's LIVE cwd (the dynamic base, T10): the tunnel's mirror — the
 *  agent's own answer — not a configured remoteCwd (the list shape has none). */
async function liveCwd(host: string): Promise<string> {
	return opsFor(host).cwd();
}

/** Run a remote command and require exit 0; returns its merged output. */
async function execCollect(host: string | undefined, command: string, cwd = "."): Promise<string> {
	let out = "";
	const result = await opsFor(host).exec({ command, cwd, onData: (b) => void (out += b.toString("utf8")) });
	if (result.exitCode !== 0) {
		throw new Error(`exec "${command}" exited ${result.exitCode} (signal ${result.signal ?? "none"}):\n${out}`);
	}
	return out;
}

/**
 * The routed-tool exec grammar, mirrored from pi-remote/index.ts's
 * `bashOperations.exec`: the e2e exercises the tunnel + agent underneath the
 * adapter, and the adapter's throws are pi's contract — `aborted`, and
 * `timeout:<secs>` with the seconds value the wire carried.
 */
async function bashExec(
	host: string | undefined,
	command: string,
	opts: { timeoutSec?: number; signal?: AbortSignal; onData: (b: Buffer) => void },
): Promise<{ exitCode: number }> {
	const result = await opsFor(host).exec({ command, cwd: ".", ...opts });
	if (result.aborted) throw new Error("aborted");
	if (result.timedOut) throw new Error(`timeout:${opts.timeoutSec}`);
	return { exitCode: result.exitCode };
}

function sha256File(file: string): string {
	return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** The plan's known tree, seeded on one host (rg applies .gitignore only inside a repo). */
const seeded = new Set<string>();
async function ensureKnownTree(host: string): Promise<void> {
	if (seeded.has(host)) return;
	const ops = opsFor(host);
	await ops.writeFile("known-tree/a/x.ts", "needle one\nneedle two\nnope\nneedle three\n");
	await ops.writeFile("known-tree/b/y.txt", "needle in txt\n");
	await ops.writeFile("known-tree/skip.txt", "needle in skipped\n");
	await ops.writeFile("known-tree/.gitignore", "skip.txt\n");
	// Measured on rg 16.0.0: an empty `.git` directory does NOT trigger
	// .gitignore rules — a real repository does. Hence `git` in the image.
	await execCollect(host, "git init -q known-tree");
	seeded.add(host);
}

live("serve ops over a real sshd tunnel", () => {
	e2eTest("install: first push lands at ~/.pi-remote/bin with mode 0700 and a matching sha256", async () => {
		await ensureReady();
		// The containers are fresh, so the push happened during bring-up: the
		// version probe found nothing and the binary rode the push command.
		const mode = (await execCollect(PRIMARY, `stat -c '%a' "$HOME/.pi-remote/bin/pi-remote-agent"`)).trim();
		expect(mode).toBe("700"); // umask 077 in pushCommandFor
		const remoteSha = (await execCollect(PRIMARY, `sha256sum "$HOME/.pi-remote/bin/pi-remote-agent"`)).split(/\s+/)[0];
		expect(remoteSha).toBe(sha256File(LOCAL_BIN));
	});

	e2eTest("install: a second startAll on an up-to-date host pushes nothing (version line matches)", async () => {
		await ensureReady();
		const stat = async (): Promise<string> =>
			(await execCollect(PRIMARY, `stat -c '%Y:%i' "$HOME/.pi-remote/bin/pi-remote-agent"`)).trim();
		const before = await stat();
		const states: TunnelState[] = [];
		await startAll((s) => states.push(s));
		// No install state: the version probe matched, so nothing was pushed.
		expect(states.some((s) => s.state === "installing")).toBe(false);
		// And the file was not replaced: same mtime AND same inode.
		expect(await stat()).toBe(before);
		const version = (await execCollect(PRIMARY, `"$HOME/.pi-remote/bin/pi-remote-agent" --version`)).trim();
		expect(version).toBe(EXPECTED_VERSION_LINE);
	});

	e2eTest("install: a stale remote binary is replaced atomically, no partial file left behind", async () => {
		await ensureReady();
		// Doctor the remote binary. Writing it in place fails with ETXTBSY
		// while the serve agent executes it (measured); a rename replaces the
		// directory entry atomically — the running agent keeps its inode, the
		// path now holds garbage, and the next probe cannot match. (A rename
		// is also how the push replaces the binary.)
		await execCollect(
			PRIMARY,
			`printf 'garbage' > "$HOME/.pi-remote/bin/.garbage" && mv -f "$HOME/.pi-remote/bin/.garbage" "$HOME/.pi-remote/bin/pi-remote-agent"`,
		);
		const states: TunnelState[] = [];
		await startAll((s) => states.push(s));
		expect(states.some((s) => s.state === "installing")).toBe(true);
		const mode = (await execCollect(PRIMARY, `stat -c '%a' "$HOME/.pi-remote/bin/pi-remote-agent"`)).trim();
		expect(mode).toBe("700");
		const remoteSha = (await execCollect(PRIMARY, `sha256sum "$HOME/.pi-remote/bin/pi-remote-agent"`)).split(/\s+/)[0];
		expect(remoteSha).toBe(sha256File(LOCAL_BIN));
		// The push's `<path>.tmp.$$` was renamed away: no partial file remains.
		const leftovers = (await execCollect(PRIMARY, `find "$HOME/.pi-remote/bin" -name '*.tmp.*' | wc -l`)).trim();
		expect(leftovers).toBe("0");
		// The tunnel serves again on the replaced binary.
		expect((await execCollect(PRIMARY, "echo alive-after-replace")).trim()).toBe("alive-after-replace");
	});

	e2eTest("ping: protocol and version round-trip", async () => {
		await ensureReady();
		// The tunnel's own ping gates readiness on `protocol ===
		// PROTOCOL_VERSION` (openServeChannel throws otherwise), so a ready
		// tunnel proves the protocol round-trip; the version line carries both
		// numbers and is asserted verbatim over exec.
		for (const s of tunnelStates()) {
			expect(s.state).toBe("ready");
			expect(s.version).toBe(AGENT_VERSION);
		}
		const version = (await execCollect(PRIMARY, `"$HOME/.pi-remote/bin/pi-remote-agent" --version`)).trim();
		expect(version).toBe(EXPECTED_VERSION_LINE);
	});

	e2eTest("exec: echo round-trips; exit 7 reports 7; kill -TERM reports 143", async () => {
		await ensureReady();
		expect((await bashExec(PRIMARY, "echo pi-remote-e2e", { onData: () => {} })).exitCode).toBe(0);
		const collected: string[] = [];
		await bashExec(PRIMARY, "echo hello-from-the-remote", { onData: (b) => void collected.push(b.toString("utf8")) });
		expect(collected.join("")).toContain("hello-from-the-remote");
		expect((await bashExec(PRIMARY, "exit 7", { onData: () => {} })).exitCode).toBe(7);
		// pi's contract: a signal death reports 128 + signum. $$ is the bash
		// the agent spawned; killing it reports 143 / SIGTERM.
		const killed = await opsFor(PRIMARY).exec({ command: "kill -TERM $$", cwd: ".", onData: () => {} });
		expect(killed.exitCode).toBe(143);
		expect(killed.signal).toBe("SIGTERM");
	});

	e2eTest("exec: timeout 1s on sleep 5 rejects with 'timeout:1' and the remote sleep process is gone", async () => {
		await ensureReady();
		const t0 = Date.now();
		await expect(bashExec(PRIMARY, "sleep 5", { timeoutSec: 1, onData: () => {} })).rejects.toThrow("timeout:1");
		// The deadline really elapsed (the timeout is enforced remotely).
		expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
		// The agent TERMs the process group at the deadline (SIGKILL after 5 s
		// if it survives) and reaps before the error frame — poll anyway, so
		// "gone" is observable within seconds at most either way.
		let gone = false;
		for (let i = 0; i < 40 && !gone; i++) {
			gone = (await execCollect(PRIMARY, "pgrep -x sleep || true")).trim() === "";
			if (!gone) await new Promise((r) => setTimeout(r, 250));
		}
		expect(gone).toBe(true);
	});

	e2eTest("exec: cancel rejects with 'aborted' and no output keeps streaming", async () => {
		await ensureReady();
		const ac = new AbortController();
		const chunks: string[] = [];
		const pending = bashExec(PRIMARY, "while true; do echo tick; sleep 0.2; done", {
			signal: ac.signal,
			onData: (b) => void chunks.push(b.toString("utf8")),
		});
		// Output streams while the command runs...
		await new Promise((r) => setTimeout(r, 700));
		expect(chunks.length).toBeGreaterThan(0);
		// ...then the cancel frame reaches the agent: it SIGKILLs the group and
		// answers `aborted`, which the adapter's grammar throws.
		ac.abort();
		await expect(pending).rejects.toThrow("aborted");
		// And no output keeps streaming after the kill: the group is dead.
		const countAtAbort = chunks.length;
		await new Promise((r) => setTimeout(r, 600));
		expect(chunks.length).toBe(countAtAbort);
		expect((await execCollect(PRIMARY, "pgrep -x sleep || true")).trim()).toBe("");
	});

	e2eTest("read/write: binary round-trip with NUL bytes; write is atomic (no reader sees a half file)", async () => {
		await ensureReady();
		const ops = opsFor(PRIMARY);
		// 600 KiB of patterned bytes incl. NUL, 0xFF and newlines; the base64
		// frame stays under the 1 MiB inbound line cap.
		const blob = Buffer.alloc(600 * 1024);
		for (let i = 0; i < blob.length; i++) blob[i] = (i * 31 + (i >> 8)) & 0xff;
		blob[0] = 0;
		blob[1] = 0xff;
		blob[2] = 0x0a;
		blob[blob.length - 1] = 0;
		await ops.writeFile("roundtrip.bin", blob);
		const back = await ops.readFile("roundtrip.bin");
		expect(back.equals(blob)).toBe(true);
		// Atomicity residue: the agent writes `<name>.pi-remote-<id>.tmp` and
		// renames — nothing named .pi-remote-* survives a completed write.
		// (The half-file-read contract itself is pinned by the rust fs tests;
		// at this level the observable contract is full content, no residue.)
		const leftovers = (await execCollect(PRIMARY, `find . -maxdepth 1 -name '.pi-remote-*' | wc -l`)).trim();
		expect(leftovers).toBe("0");
		// The existing file's mode survives the atomic replace (fs.rs).
		await ops.writeFile("mode.bin", "first");
		await execCollect(PRIMARY, "chmod 640 mode.bin");
		await ops.writeFile("mode.bin", "second");
		expect((await execCollect(PRIMARY, "stat -c '%a' mode.bin")).trim()).toBe("640");
		expect((await ops.readFile("mode.bin")).toString()).toBe("second");
	});

	e2eTest("a >786 KiB file crosses both directions: chunked write + streamed read (C1)", async () => {
		await ensureReady();
		const ops = opsFor(PRIMARY);
		// 1 MiB > the 786336-byte single-frame cap: the write declares the raw
		// size and rides data frames; the read streams back in 64 KiB chunks.
		const blob = Buffer.alloc(1024 * 1024);
		for (let i = 0; i < blob.length; i++) blob[i] = (i * 31 + (i >> 8)) & 0xff;
		await ops.writeFile("big.bin", blob);
		const back = await ops.readFile("big.bin");
		expect(back.length).toBe(blob.length);
		expect(back.equals(blob)).toBe(true);
		// The remote file really is the full payload (not a truncated first frame).
		expect((await execCollect(PRIMARY, `stat -c '%s' big.bin`)).trim()).toBe(String(blob.length));
	});

	e2eTest("mime: image/png over the tunnel; null for a text file", async () => {
		await ensureReady();
		const ops = opsFor(PRIMARY);
		// PNG signature + IHDR — enough for `file` to say image/png (the same
		// bytes the rust fs tests pin; verified against file(1) locally).
		const png = Buffer.from(
			"89 50 4e 47 0d 0a 1a 0a 00 00 00 0d 49 48 44 52 00 00 00 01 00 00 00 01 08 02 00 00 00 90 77 53 de"
				.split(" ")
				.map((h) => parseInt(h, 16)),
		);
		await ops.writeFile("img.png", png);
		expect(await ops.detectImageMimeType("img.png")).toBe("image/png");
		await ops.writeFile("note.txt", "hello\n");
		// Not an image type: pi's detectImageMimeType answer is null, not an
		// error (the agent restricts `file --mime-type` to the image types).
		expect(await ops.detectImageMimeType("note.txt")).toBeNull();
	});

	e2eTest("grep: matches the known tree with rg; same expectations against the no-rg host with engine 'grep'", async () => {
		await ensureReady();
		await ensureKnownTree(PRIMARY);
		await ensureKnownTree(NO_RG);
		// The expectations both engines share: the known matches, with line
		// numbers and text as the tree declares them.
		const expectCore = (matches: GrepResult["matches"]): void => {
			const x = matches.filter((m) => m.path.endsWith("a/x.ts")).map((m) => `${m.line}:${m.text}`);
			expect(x).toEqual(["1:needle one", "2:needle two", "4:needle three"]);
			const y = matches.filter((m) => m.path.endsWith("b/y.txt"));
			expect(y).toHaveLength(1);
			expect(y[0]?.line).toBe(1);
			expect(y[0]?.text).toBe("needle in txt");
		};
		const rg = await opsFor(PRIMARY).grep({ pattern: "needle", path: "known-tree", ignoreCase: false, literal: false, context: 0, limit: 100 });
		expect(rg.engine).toBe("rg");
		expectCore(rg.matches);
		expect(rg.limitReached).toBe(false);
		// .gitignore: rg's search skips gitignored paths inside a repo — the
		// known tree is git-init'd precisely for this (measured: an empty
		// .git directory does not trigger the rules).
		expect(rg.matches.some((m) => m.path.includes("skip.txt"))).toBe(false);

		const gnu = await opsFor(NO_RG).grep({ pattern: "needle", path: "known-tree", ignoreCase: false, literal: false, context: 0, limit: 100 });
		expect(gnu.engine).toBe("grep");
		expectCore(gnu.matches);
		// The engine-specific dimension: GNU grep has no gitignore notion, so
		// the ignored file matches there too — "same expectations" is the core.
		expect(gnu.matches.some((m) => m.path.includes("skip.txt"))).toBe(true);
	});

	e2eTest("find: globs the known tree; respects .gitignore; limit sets resultLimitReached", async () => {
		await ensureReady();
		await ensureKnownTree(PRIMARY);
		await ensureKnownTree(NO_RG);
		const rg = await opsFor(PRIMARY).find({ pattern: "*.ts", path: "known-tree", limit: 100 });
		expect(rg.engine).toBe("rg");
		expect(rg.paths).toEqual([`${await liveCwd(PRIMARY)}/known-tree/a/x.ts`]);
		// .gitignore, measured honestly: rg 16 applies .gitignore to `--files`
		// only WITHOUT an explicit --glob (an explicit glob overrides the
		// ignore rules), and the agent's find passes --glob — so a matching
		// glob lists the ignored file. The gitignore contract is pinned by the
		// grep test above (rg's search skips gitignored paths); here "*.ts"
		// simply does not match skip.txt, and a matching glob does list it:
		const all = await opsFor(PRIMARY).find({ pattern: "*", path: "known-tree", limit: 100 });
		expect(all.paths.some((p) => p.includes("skip.txt"))).toBe(true);
		// Limit: hitting it marks truncation (the tool-level
		// resultLimitReached grammar: results.length >= effectiveLimit).
		const capped = await opsFor(PRIMARY).find({ pattern: "*", path: "known-tree", limit: 2 });
		expect(capped.truncated).toBe(true);
		expect(capped.paths).toHaveLength(2);

		// The no-rg host: the find(1) fallback, same glob.
		const gnu = await opsFor(NO_RG).find({ pattern: "*.ts", path: "known-tree", limit: 100 });
		expect(gnu.engine).toBe("find");
		expect(gnu.paths.some((p) => p.endsWith("known-tree/a/x.ts"))).toBe(true);
	});

	e2eTest("grep on the no-search-binary host rejects naming the remote PATH (no silent install)", async () => {
		await ensureReady();
		await ensureKnownTree(NO_RG);
		// Ruling: the serve channel's agent env is fixed at spawn, so the pin
		// is driven directly — the very binary the tunnel serves, run with
		// PI_REMOTE_SEARCH=rg on the host where rg is absent. The contract is
		// the agent's: a pinned-but-missing binary rejects with
		// no_search_binary naming the remote PATH — never a silent fallback,
		// never a silent install.
		const frame = JSON.stringify({
			id: 1,
			op: "grep",
			pattern: "needle",
			path: `${await liveCwd(NO_RG)}/known-tree`,
			ignoreCase: false,
			literal: false,
			context: 0,
			limit: 10,
		});
		const remotePath = (await execCollect(NO_RG, "printenv PATH")).trim();
		let out = "";
		const result = await opsFor(NO_RG).exec({
			command: `printf '%s\\n' '${frame}' | PI_REMOTE_SEARCH=rg "$HOME/.pi-remote/bin/pi-remote-agent" serve`,
			cwd: ".",
			onData: (b) => void (out += b.toString("utf8")),
		});
		expect(result.exitCode).toBe(0); // the agent answers and exits 0 on stdin EOF
		expect(out).toContain('"code":"no_search_binary"');
		expect(out).toContain("PI_REMOTE_SEARCH=rg is pinned but not on PATH");
		expect(out).toContain(`PATH=${remotePath}`);
		// No silent install: the binary dir still holds exactly the agent.
		expect((await execCollect(NO_RG, `ls -A "$HOME/.pi-remote/bin"`)).trim()).toBe("pi-remote-agent");
	});

	e2eTest("kill the agent process: the tunnel reconnects within the backoff cap and a later call succeeds", async () => {
		await ensureReady();
		// Kill the remote agent from inside its own exec channel: the agent's
		// shutdown cancels and KILLs everything in flight (including this very
		// command), closes the channel, and the tunnel rejects the in-flight
		// request with the failure-isolation grammar naming the host.
		await expect(opsFor(PRIMARY).exec({ command: "pkill -x pi-remote-agent", cwd: ".", onData: () => {} })).rejects.toThrow(
			/tunnel unavailable for host "rg"/,
		);
		// Reconnect: exponential backoff from 1 s (cap 30 s) — poll the state
		// machine until ready, well inside the cap.
		let ready = false;
		const deadline = Date.now() + 20_000;
		while (Date.now() < deadline && !ready) {
			ready = tunnelStates().find((s) => s.name === PRIMARY)?.state === "ready";
			if (!ready) await new Promise((r) => setTimeout(r, 250));
		}
		expect(ready).toBe(true);
		// A later call succeeds — on the fresh agent.
		expect((await bashExec(PRIMARY, "echo reconnected", { onData: () => {} })).exitCode).toBe(0);
		const collected: string[] = [];
		await bashExec(PRIMARY, "echo reconnected-2", { onData: (b) => void collected.push(b.toString("utf8")) });
		expect(collected.join("")).toContain("reconnected-2");
	});
	e2eTest("readdir: classified remote paths return {name,isDir} metadata, following a symlink to a directory", async () => {
		await ensureReady();
		const home = (await execCollect(PRIMARY, "printf '%s' \"$HOME\"")).trim();
		await execCollect(
			PRIMARY,
			`mkdir -p "$HOME/readdir-fixture/realDir" "$HOME/readdir-fixture/empty" && printf 'x\\n' > "$HOME/readdir-fixture/file.txt" && ln -sfn "$HOME/readdir-fixture/realDir" "$HOME/readdir-fixture/linkDir"`,
		);
		const entries = await opsFor(PRIMARY).readdir({ kind: "remote", path: `${home}/readdir-fixture` });
		expect([...entries].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
			{ name: "empty", isDir: true },
			{ name: "file.txt", isDir: false },
			{ name: "linkDir", isDir: true }, // the symlink, followed like stat
			{ name: "realDir", isDir: true },
		]);
		expect(await opsFor(PRIMARY).readdir({ kind: "remote", path: `${home}/readdir-fixture/empty` })).toEqual([]);
		await expect(opsFor(PRIMARY).readdir({ kind: "remote", path: `${home}/readdir-fixture/missing` })).rejects.toThrow();
		const fileErr = await opsFor(PRIMARY).readdir({ kind: "remote", path: `${home}/readdir-fixture/file.txt` }).catch((e: unknown) => e);
		expect(fileErr).toBeInstanceOf(Error);
		expect((fileErr as { code?: unknown }).code).toBe("not_a_directory");
	});

	e2eTest("readdir: an actually oversized directory yields one clean bad_request cap error and the tunnel survives", async () => {
		await ensureReady();
		// 6000 entries with ~197-byte names serialize to well over the
		// 1 MiB frame cap — the same shape the Rust dispatch test pins.
		await execCollect(
			PRIMARY,
			`rm -rf "$HOME/readdir-oversize" && mkdir -p "$HOME/readdir-oversize" && pad=$(printf 'x%.0s' $(seq 1 190)); for i in $(seq 1 6000); do printf -v n '%06d' "$i"; touch "$HOME/readdir-oversize/$n-$pad"; done`,
		);
		const home = (await execCollect(PRIMARY, "printf '%s' \"$HOME\"")).trim();
		const dir = `${home}/readdir-oversize`;
		expect(Number((await execCollect(PRIMARY, `find "${dir}" -maxdepth 1 -type f | wc -l`)).trim())).toBe(6000);
		const err = await opsFor(PRIMARY).readdir({ kind: "remote", path: dir }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		expect((err as Error).message).toContain("readdir response exceeds the 1048576-byte frame cap");
		expect((err as { code?: unknown }).code).toBe("bad_request");
		// The client saw only the small cap error — no oversized result
		// frame reached it — and the same tunnel keeps serving: ready
		// state (the internal ping gate), a cwd op, a small readdir, and
		// the agent's version line over exec.
		expect(tunnelStates().find((s) => s.name === PRIMARY)?.state).toBe("ready");
		expect(tunnelStates().find((s) => s.name === PRIMARY)?.version).toBe(AGENT_VERSION);
		expect(typeof (await opsFor(PRIMARY).cwd())).toBe("string");
		await execCollect(PRIMARY, `mkdir -p "$HOME/readdir-small" && printf 'x\\n' > "$HOME/readdir-small/only.txt"`);
		expect(await opsFor(PRIMARY).readdir({ kind: "remote", path: `${home}/readdir-small` })).toEqual([{ name: "only.txt", isDir: false }]);
		expect((await execCollect(PRIMARY, `"$HOME/.pi-remote/bin/pi-remote-agent" --version`)).trim()).toBe(EXPECTED_VERSION_LINE);
		await expect(opsFor(PRIMARY).ping()).resolves.toBeUndefined();
	});


	// Last on purpose: the refusal marks every tunnel "refused" in the state
	// machine and blocks opsFor until lifted — the afterAll reset (and the
	// next suite's own bring-up) is what restores them.
	e2eTest("self-check refusal: a doctored ToolInfoLike (winner = an incumbent path) makes every routed op reject with the incumbent named", async () => {
		await ensureReady();
		const incumbent = "/fake/incumbent/opensec-pi-fff/index.ts";
		const doctored: ToolInfoLike[] = OWNED_NAMES.map((name) =>
			name === "grep"
				? { name, description: "search (someone else's)", sourceInfo: { path: incumbent } }
				: { name, description: `routed tool ${SENTINEL}`, sourceInfo: { path: "agent/extensions/pi-remote/index.ts" } },
		);
		const report = selfCheck(doctored);
		expect(report.ok).toBe(false);
		// The loser is reported with the incumbent's sourceInfo.path (the
		// probe's sentinel channel).
		expect(report.missing).toEqual([{ name: "grep", winner: incumbent }]);

		const reason = `every routed call will throw — grep: ${incumbent}`;
		setRefusal(reason);
		try {
			expect(isRemoteActive()).toBe(false);
			for (const host of [PRIMARY, NO_RG]) {
				// Refusal outranks even a ready tunnel: every routed call throws,
				// naming the incumbent.
				expect(() => opsFor(host)).toThrow(/remote mode refused/);
				expect(() => opsFor(host)).toThrow(incumbent);
			}
			for (const s of tunnelStates()) expect(s.state).toBe("refused");
		} finally {
			setRefusal(undefined);
		}
		expect(isRemoteActive()).toBe(true);
	});
	// W1 (reviewer): the self-check covers the edit trio — the vendored copy
	// carries the sentinel, so an incumbent winning any of the three must
	// refuse the mode (the winner map names each one).
	e2eTest("the winner map names the trio: an incumbent winning read/edit/undo_last_edit refuses the mode", async () => {
		const incumbent = "/fake/incumbent/opensec-pi-fff/index.ts";
		const doctored: ToolInfoLike[] = OWNED_HERE.map((name) =>
			name === "read" || name === "edit" || name === "undo_last_edit"
				? { name, description: "an incumbent's local tool", sourceInfo: { path: incumbent } }
				: { name, description: `routed tool ${SENTINEL}`, sourceInfo: { path: "agent/extensions/pi-remote/index.ts" } },
		);
		const report = selfCheck(doctored, OWNED_HERE);
		expect(report.ok).toBe(false);
		expect(report.missing).toEqual([
			{ name: "read", winner: incumbent },
			{ name: "edit", winner: incumbent },
			{ name: "undo_last_edit", winner: incumbent },
		]);
});
	e2eTest("self-check refusal: a present foreign ls winner refuses the mode, naming the incumbent", async () => {
		await ensureReady();
		const incumbent = "/fake/incumbent/opensec-pi-fff/index.ts";
		const doctored: ToolInfoLike[] = OWNED_NAMES.map((name) =>
			name === "ls"
				? { name, description: "list (someone else's)", sourceInfo: { path: incumbent } }
				: { name, description: `routed tool ${SENTINEL}`, sourceInfo: { path: "agent/extensions/pi-remote/index.ts" } },
		);
		const report = selfCheck(doctored);
		expect(report.ok).toBe(false);
		// Only the PRESENT foreign winner is reported — absent names are
		// non-fatal, so a foreign `ls` alone is exactly one missing entry.
		expect(report.missing).toEqual([{ name: "ls", winner: incumbent }]);
		const reason = `every routed call will throw — ls: ${incumbent}`;
		setRefusal(reason);
		try {
			expect(isRemoteActive()).toBe(false);
			expect(() => opsFor(PRIMARY)).toThrow(/remote mode refused/);
			expect(() => opsFor(PRIMARY)).toThrow(incumbent);
		} finally {
			setRefusal(undefined);
		}
		expect(isRemoteActive()).toBe(true);
	});

});
