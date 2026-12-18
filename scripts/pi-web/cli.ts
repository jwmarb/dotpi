#!/usr/bin/env bun
/**
 * pi-web CLI — D2's enrollment front door, and the operator's control verbs.
 *
 * `pi-web enroll | token | serve | status | stop`.
 *
 * The whole point of this file is one moment: the owner's phone scans a QR and
 * becomes a second frontend. Everything here serves that moment and nothing
 * else — the UI is Phase F2, the daemon's rules live in the modules it imports.
 *
 * Three rules this file is accountable for:
 *
 *   - **The URL is printed, never guessed.** The mesh address is a config value
 *     (`interfaces`), so `enroll` prints `<scheme>://<configured-host>:<port>/#enroll=<code>`
 *     — https under `lan-tls`, http otherwise (#5) — from the config it loaded. With no
 *     interface configured it prints loopback
 *     — the mesh is disconnected today, and a guessed address is a QR that scans
 *     to nothing.
 *   - **The code is the credential; the token never appears in the QR.** The
 *     printed URL carries a single-use enrollment code (120 s TTL, `auth.ts`),
 *     which the page exchanges for an `HttpOnly` cookie. A QR of the token would
 *     put the root-equivalent secret in a scannable image, in the terminal
 *     scrollback, and in anyone's camera range.
 *   - **The QR width is measured, not assumed.** `lib/widget.ts`'s rationale: an
 *     over-wide line throws in a TUI host. The daemon is not a TUI host, so this
 *     is a courtesy — but the half-block renderer stays ≤ 2 modules per cell and
 *     the width is asserted per line, so a 44-byte enrollment URL cannot wrap
 *     into an unscannable picture.
 *
 * `runCli` is pure over injected effects, so the suite drives every verb with no
 * network, no daemon spawn, and no real files outside a temp dir.
 *
 * @module scripts/pi-web/cli
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { enrollStoreForFiles, generateToken, readEnrollCodes, readTokenFile, writeTokenFile } from "./auth.js";
import { loadConfig, resolveBind } from "./config.js";
import { configFile, enrollCodesFile, heartbeatFile, pidFile, tokenFile } from "./paths.js";
import { encode, renderHalfBlocks } from "./vendor/qr.js";

/** What a verb produced: an exit code plus the lines to print. */
export interface CliResult {
	exitCode: number;
	stdout: string[];
	stderr?: string[];
}

/** The seams a verb touches outside itself. */
export interface CliEffects {
	now(): number;
	/** The config + path seams, injectable so a test runs against a temp dir. */
	configPath(): string;
	tokenPath(): string;
	enrollCodesPath(): string;
	pidPath(): string;
	heartbeatPath(): string;
	/** Print one line (the real one writes to stdout). */
	out(line: string): void;
	/** The daemon pid, when a pid file exists and the process is alive. */
	daemonPid(): number | null;
	/** Signal the daemon (`stop`). */
	kill(pid: number, signal: NodeJS.Signals): void;
	/**
	 * Start the daemon. `foreground:false` is the detached spawn (the normal
	 * `serve`); `true` runs it in THIS process's foreground — stdio inherited,
	 * blocked until it exits (W10: the flag used to be forwarded as an argv the
	 * daemon ignores, while the child stayed detached).
	 *
	 * The return is the child's EXIT STATUS, or `undefined` when nobody waited for
	 * it (the detached arm — the launcher's re-check is that arm's crash recovery).
	 * `--foreground` runs the daemon to completion in THIS process, so its status
	 * is the daemon's own verdict and `serve` propagates it: a bind refusal exits
	 * the child 2, and printing "daemon started" with exit 0 would hide that.
	 */
	spawnDaemon(args: readonly string[], foreground: boolean): number | undefined;
	log?(message: string): void;
}

/**
 * The daemon's spawn argv, as one pure function so the measured shape is
 * pinnable without spawning anything (W10 / spikes §Step 5b).
 *
 * `process.execPath` — bun.exe or node.exe — never the literal `"bun"` (a PATH
 * lookup that fails silently on a host without it) and never a `pi` program
 * (`pi.exe` swallows the script as its own argv and hangs: ETIMEDOUT).
 */
export function daemonArgv(args: readonly string[] = []): string[] {
	return [process.execPath, join(fileURLToPath(new URL("daemon.ts", import.meta.url))), ...args];
}

/** The default effects: the real files, the real signals, the real stdout. */
export function defaultEffects(): CliEffects {
	return {
		now: Date.now,
		configPath: () => configFile(),
		tokenPath: () => tokenFile(),
		enrollCodesPath: () => enrollCodesFile(),
		pidPath: () => pidFile(),
		heartbeatPath: () => heartbeatFile(),
		out: (line) => process.stdout.write(`${line}\n`),
		daemonPid: readDaemonPid,
		kill: (pid, signal) => process.kill(pid, signal),
		spawnDaemon: (args, foreground) => {
			// W10: the argv is the MEASURED one (spikes §Step 5b):
			// `[process.execPath, <repo>\scripts\pi-web\daemon.ts]`. The old
			// `["bun", "run", …]` resolved `bun` off PATH, so on a host without it
			// `pi-web serve` failed silently (stderr was "ignore").
			const argv = daemonArgv(args);
			if (foreground) {
				// Foreground: block this CLI until the daemon exits, stdio inherited —
				// the operator's "run it here" (Ctrl+C stops both).
				const result = spawnSync(argv[0]!, argv.slice(1), { stdio: "inherit" });
				// The child's verdict, not a guess: a signal-killed or unspawnable
				// child reports `null` status — surface it as a failure, never as 0.
				return result.status ?? 1;
			}
			// The repo's tsc base types `import.meta` as Node's (no Bun's `.dir`), and
			// declares no `Bun` global — see the note at the foot of this file.
			Bun.spawn(argv, { stdout: "ignore", stderr: "ignore", detached: true });
			return undefined; // detached: the launcher's re-check is this arm's crash recovery
		},
	};
}

/**
 * The daemon's pid, from its pid file, **validated**: a stale pid is reported as
 * no daemon, because a pid is only evidence while the process behind it is ours.
 */
function readDaemonPid(): number | null {
	try {
		const pid = Number.parseInt(readFileSync(pidFile(), "utf8").trim(), 10);
		if (!Number.isInteger(pid) || pid <= 0) return null;
		process.kill(pid, 0); // signal 0 = "is it there", never delivers
		return pid;
	} catch {
		return null;
	}
}

export const USAGE = [
	"pi-web — the phone frontend for pi sessions",
	"",
	"  enroll [--print-only]   mint a single-use code; print the URL + a terminal QR",
	"  token [--rotate]        print the access token (root-equivalent); --rotate mints a new one",
	"  serve [--foreground]    start the daemon (detached by default)",
	"  status                  daemon, token, config, bind, and pending-code state",
	"  stop                    ask the daemon to shut down",
	"",
	"The enrollment URL carries a one-time code, never the token.",
].join("\n");
/**
 * Printed with the token, every time the token is printed. The token is
 * root-equivalent (it drives pi's bash tool), and a token pasted into a chat or
 * committed to a repo is the incident this line exists to prevent.
 */
export const ROOT_WARNING = "root-equivalent: it drives pi's bash tool. Never paste it into a chat, a log, or a repo.";


/** The URL the owner scans: the printed mesh host, the code in the hash. */
export function enrollUrl(host: string, port: number, code: string, opts: { tls?: boolean } = {}): string {
	// The hash, not the query: a fragment is never sent to the server, never
	// lands in an access log, and `history.replaceState` strips it client-side.
	// #5: the scheme follows the LISTENER — `lan-tls` serves https (D2), so a
	// QR of it must say https; mesh/loopback is plaintext http. Hardcoding
	// `http://` pointed a LAN-TLS QR at the wrong scheme.
	return `${opts.tls ? "https" : "http"}://${host}:${port}/#enroll=${code}`;
}

/**
 * The QR block for a terminal. Half blocks pack two module rows per line, so the
 * width is modules + 2×quiet columns, one cell each — measured per line, which
 * is the `lib/widget.ts` discipline (an over-wide line is the failure mode).
 */
export function enrollQr(url: string, opts: { quiet?: number } = {}): string[] {
	const qr = encode(url, "M");
	const block = renderHalfBlocks(qr, { quiet: opts.quiet ?? 2 });
	return block.split("\n").filter((line) => line !== "");
}

/** The token: load it, minting once at 0600 (`auth.ts` owns the mode and the atomic write). */
function ensureToken(effects: CliEffects): string {
	const existing = readTokenFile(effects.tokenPath());
	if (existing) return existing;
	const token = generateToken();
	writeTokenFile(effects.tokenPath(), token);
	return token;
}

/**
 * The CLI dispatcher. `argv` is `process.argv.slice(2)`; effects are the file and
 * process seams.
 */
export function runCli(argv: readonly string[], effects: CliEffects = defaultEffects()): CliResult {
	const [command, ...rest] = argv;
	const flags = new Set(rest.filter((a) => a.startsWith("--")));
	const config = loadConfig(effects.configPath()).config;

	switch (command) {
		case undefined:
		case "help":
		case "--help": {
			effects.out(USAGE);
			return { exitCode: 0, stdout: [USAGE] };
		}

		case "enroll": {
			// A code is minted against a token, so the token must exist. Minting it
			// here is the same 0600 write the daemon does — one file, one shape.
			ensureToken(effects);
			const store = enrollStoreForFiles({ tokenFile: effects.tokenPath(), enrollCodesFile: effects.enrollCodesPath() }, effects.now);
			const code = store.issue();
			// D2: the printed host is a config value, never a guess. No interface
			// configured ⇒ loopback, which is the exchange path that is testable today.
			const host = config.interfaces[0] ?? "127.0.0.1";
			const url = enrollUrl(host, config.port, code.code, { tls: config.trust === "lan-tls" });
			effects.out(url);
			if (!flags.has("--print-only")) {
				for (const line of enrollQr(url)) effects.out(line);
			}
			effects.out(`code valid until ${new Date(code.expiresAt).toISOString()} — single use`);
			return { exitCode: 0, stdout: [url] };
		}

		case "token": {
			if (flags.has("--rotate")) {
				const token = generateToken();
				writeTokenFile(effects.tokenPath(), token);
				effects.out("token rotated — the old token is dead; re-enroll every device");
			}
			const token = readTokenFile(effects.tokenPath());
			if (!token) {
				const created = ensureToken(effects);
				effects.out(created);
				// Minted-or-existing makes no difference to the risk: a root-equivalent
				// token is on the terminal either way, so the warning rides with it.
				ROOT_WARNING.split("\n").forEach((line) => effects.out(line));
				return { exitCode: 0, stdout: [] };
			}
			// Root-equivalent: printed only because the operator asked for it, and
			// the warning rides with it.
			effects.out(token);
			effects.out(ROOT_WARNING);
			return { exitCode: 0, stdout: [] };
		}

		case "serve": {
			const pid = effects.daemonPid();
			if (pid !== null) {
				effects.out(`already running (pid ${pid})`);
				return { exitCode: 0, stdout: [] };
			}
			// W10: `--foreground` is a real mode now (it used to be forwarded as an
			// argv the daemon ignores, while the child stayed detached anyway).
			const foreground = flags.has("--foreground");
			const status = effects.spawnDaemon([], foreground);
			if (!foreground || status === undefined) {
				effects.out("daemon started");
				return { exitCode: 0, stdout: [] };
			}
			// Foreground: spawnSync ran the daemon to completion in THIS process, so
			// its exit status IS the daemon's verdict — a bind refusal exits 2
			// (daemon.ts's `main`), and the child's own stderr already rode the
			// inherited stdio. Printing "daemon started" and returning 0 anyway
			// would report a refusal as a success.
			if (status !== 0) {
				return { exitCode: status, stdout: [], stderr: [`daemon exited with status ${status} — it did not start cleanly; the reason is in the daemon's log`] };
			}
			return { exitCode: 0, stdout: [] };
		}

		case "status": {
			const pid = effects.daemonPid();
			const lines: string[] = [];
			lines.push(`daemon   ${pid === null ? "not running" : `running (pid ${pid})`}`);
			// The heartbeat is the liveness signal the launcher reads.
			lines.push(`heartbeat ${existsSync(effects.heartbeatPath()) ? readFileSync(effects.heartbeatPath(), "utf8").trim() : "none"}`);
			lines.push(`token    ${readTokenFile(effects.tokenPath()) ? "present (mode 0600)" : "not minted"}`);
			const bind = resolveBind(config);
			lines.push(bind.ok ? `bind     ${bind.bind.tls ? "https" : "http"}://${bind.bind.hosts.join(", ")}:${bind.bind.port} (trust=${bind.bind.trust})` : `bind     REFUSED [${bind.code}] ${bind.reason}`);
			// Codes are named by count, never by value: a live code is a credential.
			const live = readEnrollCodes(effects.enrollCodesPath()).filter((c) => !c.consumed && c.expiresAt > effects.now()).length;
			lines.push(`codes    ${live} live enrollment code(s)`);
			for (const line of lines) effects.out(line);
			return { exitCode: bind.ok ? 0 : 1, stdout: lines };
		}

		case "stop": {
			const pid = effects.daemonPid();
			if (pid === null) {
				effects.out("not running");
				return { exitCode: 0, stdout: [] };
			}
			effects.kill(pid, "SIGTERM"); // the daemon's own clean shutdown: lock dropped, server closed
			effects.out(`sent SIGTERM to ${pid}`);
			return { exitCode: 0, stdout: [] };
		}

		default: {
			return { exitCode: 2, stdout: [], stderr: [`unknown command "${command}"\n\n${USAGE}`] };
		}
	}
}

// A CLI entrypoint: the shebang marks it, so check.sh PARSES this file and never
// imports it — `runCli` runs exactly when a human (or the launcher) invokes it.
if (import.meta.main) {
	const result = runCli(process.argv.slice(2));
	for (const line of result.stderr ?? []) process.stderr.write(`${line}\n`);
	process.exit(result.exitCode);
}

/**
 * The `Bun.spawn` slice this file uses.
 *
 * Declared locally because the repo's tsc base is `types: ["node"]` with no
 * `@types/bun` (the dependency-free rule: bun builtins only). Same shape as
 * `server.ts`'s local `Bun.serve` declaration, so both files typecheck under the
 * repo's own configuration.
 */
declare const Bun: {
	spawn(commands: string[] | readonly string[], options?: Record<string, unknown>): { exitCode: Promise<number | null> };
};