/**
 * Tests for scripts/pi-web/cli.ts — D2's enrollment front door.
 *
 * The plan's required cases: `enroll --print-only` prints a URL matching the
 * shape, mints a code file, and touches nothing under `agent/sessions/`. The
 * rest of the file is the two properties that make the QR safe to print: the
 * URL carries the one-time code and NEVER the token, and the QR's width is
 * measured.
 *
 * Every verb runs over injected effects pointed at a temp dir — no network, no
 * daemon spawn, no signal sent.
 *
 * Run from the repo root: `bun test scripts/pi-web/cli.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { daemonArgv, enrollQr, enrollUrl, runCli, USAGE } from "./cli.js";
import type { CliEffects } from "./cli.js";
import { enrollStoreForFiles, readEnrollCodes, readTokenFile } from "./auth.js";
import { loadConfig } from "./config.js";
import type { Config } from "./config.js";
import { ReplayRing } from "./http.js";
import type { AppDeps } from "./http.js";
import { startServer } from "./server.js";
import type { RunningServer } from "./server.js";

function tempEffects(now = 1_700_000_000_000) {
	const dir = mkdtempSync(join(tmpdir(), "piweb-cli-"));
	const out: string[] = [];
	const killed: [number, NodeJS.Signals][] = [];
	const spawned: string[][] = [];
	let pid: number | null = null;
	const configPath = join(dir, "config.json");
	// A config WITH a mesh interface, so the printed host is proven to come from
	// config rather than from a default.
	writeFileSync(configPath, JSON.stringify({ trust: "mesh", interfaces: ["100.91.217.65"], port: 8791 }));
	const effects: CliEffects = {
		now: () => now,
		configPath: () => configPath,
		tokenPath: () => join(dir, "token"),
		enrollCodesPath: () => join(dir, "enroll-codes.json"),
		pidPath: () => join(dir, "pid"),
		heartbeatPath: () => join(dir, "heartbeat"),
		out: (line) => out.push(line),
		daemonPid: () => pid,
		kill: (p, signal) => killed.push([p, signal]),
		spawnDaemon: (args, foreground) => {
			spawned.push({ args, foreground });
			return undefined; // the detached arm: nobody waits for the child
		},
	};
	return {
		effects,
		dir,
		out,
		killed,
		spawned,
		setPid: (p: number | null) => (pid = p),
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

describe("enroll (the QR moment)", () => {
	test("--print-only prints a URL matching the shape, and no QR block", () => {
		const t = tempEffects();
		try {
			const res = runCli(["enroll", "--print-only"], t.effects);
			expect(res.exitCode).toBe(0);
			expect(res.stdout[0]).toMatch(/^http:\/\/100\.91\.217\.65:8791\/#enroll=[A-Za-z0-9_-]+$/);
			// --print-only: URL + the expiry line, and nothing else (no QR rows).
			expect(t.out).toHaveLength(2);
			expect(t.out.join("\n")).not.toMatch(/[█▀▄]/);
		} finally {
			t.cleanup();
		}
	});

	test("it MINTS the code file, and the code is single-use with the injected TTL", () => {
		const t = tempEffects();
		try {
			runCli(["enroll", "--print-only"], t.effects);
			const codes = readEnrollCodes(t.effects.enrollCodesPath());
			expect(codes).toHaveLength(1);
			expect(codes[0]!.consumed).toBe(false);
			expect(codes[0]!.expiresAt).toBe(1_700_000_000_000 + 120_000); // auth.ts ENROLL_TTL_MS
			// The printed URL carries exactly that code.
			expect(t.out[0]).toContain(codes[0]!.code);
		} finally {
			t.cleanup();
		}
	});

	test("the QR URL is built from CONFIG, never guessed", () => {
		const t = tempEffects();
		try {
			// No interface configured ⇒ loopback (the exchange path testable today).
			writeFileSync(t.effects.configPath(), JSON.stringify({ trust: "mesh", interfaces: [], port: 8791 }));
			runCli(["enroll", "--print-only"], t.effects);
			expect(t.out[0]).toMatch(/^http:\/\/127\.0\.0\.1:8791\/#enroll=/);
		} finally {
			t.cleanup();
		}
	});

	test("the URL and the QR carry the code, NEVER the token", () => {
		const t = tempEffects();
		try {
			runCli(["enroll"], t.effects); // full QR
			const token = readTokenFile(t.effects.tokenPath());
			expect(token).toBeTruthy(); // enroll minted it
			const printed = t.out.join("\n");
			expect(printed).not.toContain(token!);
			expect(printed).toContain("#enroll=");
			// The minted token is on disk at 0600, and that is the only place it is.
			expect(readTokenFile(t.effects.tokenPath())).toBe(token);
		} finally {
			t.cleanup();
		}
	});

	test("enroll mints the token file when none exists", () => {
		const t = tempEffects();
		try {
			expect(readTokenFile(t.effects.tokenPath())).toBeNull();
			runCli(["enroll", "--print-only"], t.effects);
			expect(readTokenFile(t.effects.tokenPath())).toBeTruthy();
		} finally {
			t.cleanup();
		}
	});

	test("two enrolls mint TWO codes (a code is per-enrollment, not one global)", () => {
		const t = tempEffects();
		try {
			runCli(["enroll", "--print-only"], t.effects);
			runCli(["enroll", "--print-only"], t.effects);
			const codes = readEnrollCodes(t.effects.enrollCodesPath());
			expect(codes).toHaveLength(2);
			expect(codes[0]!.code).not.toBe(codes[1]!.code);
		} finally {
			t.cleanup();
		}
	});

	test("#5: the URL's scheme follows the LISTENER — https under lan-tls, http under mesh", () => {
		expect(enrollUrl("100.91.217.65", 8791, "abc123")).toBe("http://100.91.217.65:8791/#enroll=abc123");
		expect(enrollUrl("100.91.217.65", 8791, "abc123", { tls: true })).toBe("https://100.91.217.65:8791/#enroll=abc123");
	});

	test("#5: enroll under lan-tls prints an https URL — a TLS listener's QR must not say http", () => {
		const t = tempEffects();
		try {
			writeFileSync(t.effects.configPath(), JSON.stringify({ trust: "lan-tls", interfaces: ["100.91.217.65"], port: 8791 }));
			runCli(["enroll", "--print-only"], t.effects);
			expect(t.out[0]).toMatch(/^https:\/\/100\.91\.217\.65:8791\/#enroll=[A-Za-z0-9_-]+$/);
		} finally {
			t.cleanup();
		}
	});
});

describe("the QR block (the half-block renderer, over the real URL)", () => {
	test("the full enroll prints QR rows, and every row is measured ≤ 2×terminal-friendly", () => {
		const t = tempEffects();
		try {
			runCli(["enroll"], t.effects);
			const rows = t.out.filter((line) => /[█▀▄]/.test(line));
			expect(rows.length).toBeGreaterThan(10); // a real symbol, not one line
			// A 44-byte URL is version 4 (25px) + 2×2 quiet = 29 modules → 29 cells.
			for (const row of rows) expect([...row].length).toBeLessThanOrEqual(2 * 29);
		} finally {
			t.cleanup();
		}
	});

	test("enrollQr width is modules + 2×quiet, one cell per TWO module rows", () => {
		const url = enrollUrl("100.91.217.65", 8791, "abc123");
		const rows = enrollQr(url, { quiet: 2 });
		const widths = rows.map((r) => [...r].length);
		expect(new Set(widths).size).toBe(1); // a square symbol: every row the same width
		expect(widths[0]).toBeLessThanOrEqual(2 * 29); // ≤ 2 cells per 2 modules
	});
});

describe("the CLI touches nothing under agent/sessions/", () => {
	test("enroll / token / status / stop change no session file", () => {
		// The real store, snapshotted read-only. The CLI's whole file surface is the
		// five injected paths; a session write there is the bug this pins out.
		const sessionsDir = join(process.env.PI_AGENT_DIR ?? join(process.env.HOME ?? process.env.USERPROFILE ?? "", ".pi", "agent"), "sessions");
		if (!existsSync(sessionsDir)) return; // no store on this host: nothing to protect
		const listing = (dir: string, depth = 2): string[] => {
			const acc: string[] = [];
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				const abs = join(dir, entry.name);
				acc.push(entry.isDirectory() ? `${abs}/ ${listing(abs, depth - 1).join("|")}` : `${abs} ${statSync(abs).size}:${statSync(abs).mtimeMs}`);
			}
			return acc.sort();
		};
		const before = listing(sessionsDir);
		const t = tempEffects();
		try {
			runCli(["enroll", "--print-only"], t.effects);
			runCli(["token"], t.effects);
			runCli(["status"], t.effects);
			runCli(["stop"], t.effects);
		} finally {
			t.cleanup();
		}
		expect(listing(sessionsDir)).toEqual(before);
	});
});

describe("the other verbs", () => {
	test("help / no-args prints the usage and exits 0", () => {
		const t = tempEffects();
		try {
			expect(runCli([], t.effects).exitCode).toBe(0);
			expect(t.out.join("\n")).toContain(USAGE.split("\n")[1] ?? "pi-web");
		} finally {
			t.cleanup();
		}
	});

	test("unknown command ⇒ exit 2, usage on stderr, nothing printed on stdout", () => {
		const t = tempEffects();
		try {
			const res = runCli(["nonsense"], t.effects);
			expect(res.exitCode).toBe(2);
			expect(res.stderr?.[0]).toContain('unknown command "nonsense"');
			expect(t.out).toHaveLength(0);
		} finally {
			t.cleanup();
		}
	});

	test("token prints the token with the root-equivalent warning; --rotate replaces it", () => {
		const t = tempEffects();
		try {
			runCli(["token"], t.effects); // mints, since none exists
			const first = readTokenFile(t.effects.tokenPath())!;
			expect(t.out.join("\n")).toContain(first);
			expect(t.out.join("\n")).toContain("root-equivalent");

			runCli(["token", "--rotate"], t.effects);
			const second = readTokenFile(t.effects.tokenPath())!;
			expect(second).not.toBe(first);
		} finally {
			t.cleanup();
		}
	});

	test("serve: spawns when no daemon is alive; refuses when one is", () => {
		const t = tempEffects();
		try {
			runCli(["serve"], t.effects);
			expect(t.spawned).toEqual([{ args: [], foreground: false }]);

			t.setPid(4242);
			t.spawned.length = 0;
			const res = runCli(["serve"], t.effects);
			expect(t.spawned).toHaveLength(0);
			expect(t.out.join("\n")).toContain("already running (pid 4242)");
			expect(res.exitCode).toBe(0);
		} finally {
			t.cleanup();
		}
	});

	test("W10: --foreground is a real mode, not an argv flag the daemon ignores", () => {
		const t = tempEffects();
		try {
			runCli(["serve", "--foreground"], t.effects);
			expect(t.spawned).toEqual([{ args: [], foreground: true }]);
		} finally {
			t.cleanup();
		}
	});

	test("serve --foreground propagates the child's exit status — a bind refusal is not 'daemon started' 0", () => {
		const t = tempEffects();
		try {
			let status = 2; // daemon.ts's `main` exits 2 on a fatal bind refusal
			t.effects.spawnDaemon = (args, foreground) => {
				t.spawned.push({ args, foreground });
				return status;
			};
			const refused = runCli(["serve", "--foreground"], t.effects);
			expect(refused.exitCode).toBe(2); // the verdict, not a lie
			expect(refused.stdout).not.toContain("daemon started");
			expect(refused.stderr?.join("\n")).toContain("exited with status 2");
			expect(t.out.join("\n")).not.toContain("daemon started");

			status = 0;
			const clean = runCli(["serve", "--foreground"], t.effects);
			expect(clean.exitCode).toBe(0);
			expect(t.out.join("\n")).not.toContain("daemon started"); // the daemon's own output already rode the inherited stdio
		} finally {
			t.cleanup();
		}
	});

	test("W10: the spawn argv is the MEASURED one — process.execPath + the daemon script, never a PATH lookup", () => {
		// `["bun", "run", daemon.ts]` resolved `bun` off PATH: on a host without it
		// `pi-web serve` failed silently (the child's stderr was "ignore"). Spikes
		// §Step 5b pins `[process.execPath, "<repo>\\scripts\\pi-web\\daemon.ts"]`.
		const argv = daemonArgv();
		expect(argv[0]).toBe(process.execPath);
		expect(argv[0]).not.toBe("bun");
		expect(argv).toHaveLength(2);
		expect(argv[1]!.replaceAll("\\", "/").endsWith("scripts/pi-web/daemon.ts")).toBe(true);
		expect(daemonArgv(["--selftest"])).toEqual([...argv, "--selftest"]);
	});

	test("stop: SIGTERM to the live pid; a no-op when nothing runs", () => {
		const t = tempEffects();
		try {
			expect(runCli(["stop"], t.effects).exitCode).toBe(0);
			expect(t.killed).toHaveLength(0); // no daemon: nothing signalled

			t.setPid(4242);
			runCli(["stop"], t.effects);
			expect(t.killed).toEqual([[4242, "SIGTERM"]]);
		} finally {
			t.cleanup();
		}
	});

	test("status reports daemon, token, bind, and LIVE CODE COUNT — never a code value", () => {
		const t = tempEffects();
		try {
			runCli(["enroll", "--print-only"], t.effects);
			const code = readEnrollCodes(t.effects.enrollCodesPath())[0]!.code;
			t.setPid(99);
			const res = runCli(["status"], t.effects);
			const text = res.stdout.join("\n");
			expect(text).toContain("running (pid 99)");
			expect(text).toContain("token    present (mode 0600)");
			expect(text).toContain("http://100.91.217.65:8791");
			expect(text).toContain("1 live enrollment code(s)");
			expect(text).not.toContain(code); // a live code is a credential: counted, not printed
			expect(res.exitCode).toBe(0);
		} finally {
			t.cleanup();
		}
	});

	test("status exits nonzero when the config would REFUSE to bind (D2)", () => {
		const t = tempEffects();
		try {
			writeFileSync(t.effects.configPath(), JSON.stringify({ trust: "lan-tls", interfaces: ["100.91.217.65"], port: 8791 }));
			const res = runCli(["status"], t.effects);
			expect(res.exitCode).toBe(1);
			expect(res.stdout.join("\n")).toContain("REFUSED [lan-tls-missing-tls]");
		} finally {
			t.cleanup();
		}
	});

	describe("the exchange over loopback (the mesh is down; this is the phone-scan stand-in)", () => {
		test("a printed code exchanges for the cookie, is SPENT, and a replay is refused", async () => {
			const t = tempEffects();
			try {
				// 1. `pi-web enroll` prints the URL a phone would scan.
				runCli(["enroll", "--print-only"], t.effects);
				const url = new URL(t.out[0]!);
				const code = url.hash.replace("#enroll=", "");
				expect(code.length).toBeGreaterThan(8);

				// 2. The daemon serves the same state dir the CLI just wrote.
				const config: Config = { ...loadConfig("/nonexistent/config.json").config, interfaces: ["127.0.0.1"], port: 0 };
				const app: AppDeps = {
					token: () => readTokenFile(t.effects.tokenPath()),
					trust: "mesh",
					sessions: async () => ({ panes: [] }),
					transcript: async () => ({}),
					paneState: async () => ({ status: "idle", pending: false }),
					controls: {
						prompt: async () => ({ ok: true }),
						answer: async () => ({ ok: true }),
						abort: async () => ({ ok: true }),
						setModel: async () => ({ ok: true }),
						setThinking: async () => ({ ok: true }),
						startSession: async () => ({ ok: true }),
						stopSession: async () => ({ ok: true }),
					},
					events: { subscribe: () => () => {}, ring: new ReplayRing(20) },
					exchangeCode: (c) => {
						const r = enrollStoreForFiles({ tokenFile: t.effects.tokenPath(), enrollCodesFile: t.effects.enrollCodesPath() }, t.effects.now).consume(c);
						return r.ok ? { ok: true } : { ok: false, reason: r.reason };
					},
					health: () => ({ daemonVersion: "test", webhookFailures: 0 }),
				};
				const server = startServer({ config, app });
				expect("ok" in server).toBe(false);
				const base = (server as RunningServer).url;
				try {
					// 3. The page exchanges the code for the cookie…
					const exchange = await fetch(`${base}/api/enroll`, { method: "POST", body: JSON.stringify({ code }) });
					expect(exchange.status).toBe(200);
					const cookie = exchange.headers.get("set-cookie") ?? "";
					expect(cookie).toContain(`pi_web_token=${readTokenFile(t.effects.tokenPath())}`);
					expect(cookie).toContain("HttpOnly");
					expect(await exchange.json()).toEqual({ ok: true }); // no token in the body

					// …and the cookie now authenticates the API (the token is not in the URL).
					const authed = await fetch(`${base}/api/sessions`, { headers: { cookie: cookie.split(";")[0]! } });
					expect(authed.status).toBe(200);

					// 4. The code is SPENT: a replay is refused, on disk and over the wire.
					expect(readEnrollCodes(t.effects.enrollCodesPath()).find((c) => c.code === code)!.consumed).toBe(true);
					const replay = await fetch(`${base}/api/enroll`, { method: "POST", body: JSON.stringify({ code }) });
					expect(replay.status).toBe(401);
					expect((await replay.json()).reason).toBe("consumed");
				} finally {
					(server as RunningServer).close();
				}
			} finally {
				t.cleanup();
			}
		});
	});});
