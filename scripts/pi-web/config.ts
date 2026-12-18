/**
 * config — the daemon's configuration: load-safe, and the bind guard (D2).
 *
 * Two pure halves, no fs, no sockets:
 *
 *   1. {@link parseConfig} — coerce an untrusted object (the JSON the operator
 *      wrote) into a {@link Config}. **It never throws**: a malformed value
 *      falls back to the default for that key and contributes one warning
 *      string. This is the `lib/settings.ts` contract applied to the daemon's
 *      own config: a typo in `config.json` must not take the daemon down at
 *      startup, because a daemon that will not start means the owner has no
 *      window onto running sessions. The daemon logs the warnings and runs on
 *      the defaults.
 *   2. {@link resolveBind} — the anti-goal guard. D2 is mesh-only by default and
 *      LAN is an explicit, TLS-gated opt-in, so the bind decision is made here,
 *      as data, and is unit-testable on any host:
 *
 *        - **wildcards are an explicit opt-in (owner decision 2026-12-18, which
 *          reverses D2's refusal).** A wildcard ADDRESS (`0.0.0.0`, `::`,
 *          `[::]`) listed in `interfaces` is bound as written — every
 *          interface, so the operator chose it in their own config. The
 *          non-address spellings (`*`, `all`, empty) are still refused: they
 *          are not bindable hostnames. The mesh default binds the named mesh
 *          interface, or loopback when no interface is configured.
 *        - **`lan-tls` refuses to start without a cert and a key** — and its
 *          refusal carries the elevated `New-NetFirewallRule` command, scoped
 *          to the port and the private profile, as a documented operator step
 *          (the daemon never runs it; that needs elevation).
 *
 * {@link loadConfig} is the one impure helper: it reads the file (default
 * {@link configFile}) and hands the parsed object to {@link parseConfig},
 * so the *loading* shares the same never-throws contract (an unreadable file is
 * "no config, defaults apply", a warning, not a crash).
 *
 * The shape is the tracked `agent/pi-web/config.example.json`, field for field.
 *
 * @module scripts/pi-web/config
 */
import { readFileSync } from "node:fs";

import { configFile } from "./paths.js";

/** D2 trust boundary: mesh-only (plaintext inside the tunnel) vs an explicit LAN+TLS opt-in. */
export type Trust = "mesh" | "lan-tls";

export interface ProjectEntry {
	/** The name shown in the start-session picker. */
	name: string;
	/** The launch directory. D4 is "any path" — this is a picker convenience, not an allowlist. */
	path: string;
	/** Advisory UI metadata; the daemon always passes `--approve` (D4). */
	trusted: boolean;
}

export interface WebhookConfig {
	/** D1: fire the outbound webhook at all. OFF by default (the owner gave no target). */
	on: boolean;
	/** The owner's target URL (Shortcuts / ntfy / personal). No secrets in it. */
	url: string;
}

/** The fully-resolved config: every field present, every field valid. */
export interface Config {
	trust: Trust;
	/** Interface names or literal addresses to bind. Empty + `mesh` → loopback. */
	interfaces: string[];
	port: number;
	tls: { cert: string; key: string };
	projects: ProjectEntry[];
	webhook: WebhookConfig;
	/** D3/D11 zero-parent grace, ms. */
	graceMs: number;
	/** D9 phone transcript payload cap. */
	maxInitialEntries: number;
}

/** Field-by-field defaults (the `config.example.json` shape, unconfigured). */
export const DEFAULT_CONFIG: Config = {
	trust: "mesh",
	interfaces: [],
	port: 8791,
	tls: { cert: "", key: "" },
	projects: [],
	webhook: { on: false, url: "" },
	graceMs: 60_000,
	maxInitialEntries: 200,
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const str = (v: unknown, fallback: string, warn: string[], key: string): string => {
	if (typeof v === "string") return v;
	if (v !== undefined) warn.push(`${key}: expected a string, got ${JSON.stringify(v)} — using default`);
	return fallback;
};

const num = (v: unknown, fallback: number, warn: string[], key: string, min = 1, max = Number.MAX_SAFE_INTEGER): number => {
	if (typeof v === "number" && Number.isFinite(v) && v >= min && v <= max) return v;
	if (v !== undefined) warn.push(`${key}: expected a number in ${min}..${max}, got ${JSON.stringify(v)} — using default`);
	return fallback;
};

const bool = (v: unknown, fallback: boolean, warn: string[], key: string): boolean => {
	if (typeof v === "boolean") return v;
	if (v !== undefined) warn.push(`${key}: expected true/false, got ${JSON.stringify(v)} — using default`);
	return fallback;
};

const TRUSTS: readonly Trust[] = ["mesh", "lan-tls"];

const oneString = (v: unknown, fallback: string, warn: string[], key: string, enumValues: readonly string[]): string => {
	if (typeof v === "string" && (enumValues as readonly string[]).includes(v)) return v;
	if (v !== undefined) warn.push(`${key}: expected one of ${enumValues.join(", ")} — using default`);
	return fallback;
};

/** Coerce the interfaces list: keep non-empty strings, drop the rest with one warning. */
function parseInterfaces(v: unknown, warn: string[]): string[] {
	if (v === undefined) return [];
	if (!Array.isArray(v)) {
		warn.push("interfaces: expected an array of strings — using default (empty)");
		return [];
	}
	const out: string[] = [];
	for (const item of v) {
		if (typeof item === "string" && item.trim() !== "") out.push(item.trim());
		else warn.push(`interfaces: ignoring non-string entry ${JSON.stringify(item)}`);
	}
	return out;
}

function parseProjects(v: unknown, warn: string[]): ProjectEntry[] {
	if (v === undefined) return [];
	if (!Array.isArray(v)) {
		warn.push("projects: expected an array — using default (empty)");
		return [];
	}
	const out: ProjectEntry[] = [];
	for (const item of v) {
		if (!isRecord(item) || typeof item.path !== "string" || item.path.trim() === "") {
			warn.push(`projects: ignoring an entry with no path (${JSON.stringify(item)})`);
			continue;
		}
		out.push({
			name: typeof item.name === "string" && item.name.trim() !== "" ? item.name : item.path,
			path: item.path.trim(),
			trusted: item.trusted === true,
		});
	}
	return out;
}

export interface ParseResult {
	config: Config;
	/** One entry per field that fell back to a default (empty when the input was clean). */
	warnings: string[];
}

/**
 * Coerce any parsed-JSON value into a valid {@link Config}, collecting warnings.
 * Never throws. A non-object input (a JSON array, a scalar, `null`) is "no
 * config": the defaults, with one warning.
 */
export function parseConfig(raw: unknown): ParseResult {
	const warnings: string[] = [];
	if (raw !== undefined && raw !== null && !isRecord(raw)) {
		warnings.push("config: the file is not a JSON object — using all defaults");
		return { config: { ...DEFAULT_CONFIG, tls: { ...DEFAULT_CONFIG.tls }, webhook: { ...DEFAULT_CONFIG.webhook } }, warnings };
	}
	const obj = isRecord(raw) ? raw : {};

	const tlsRaw = isRecord(obj.tls) ? obj.tls : {};
	if (obj.tls !== undefined && !isRecord(obj.tls)) warnings.push("tls: expected an object {cert,key} — using default");
	const webhookRaw = isRecord(obj.webhook) ? obj.webhook : {};
	if (obj.webhook !== undefined && !isRecord(obj.webhook)) warnings.push("webhook: expected an object {on,url} — using default (off)");

	const config: Config = {
		trust: oneString(obj.trust, DEFAULT_CONFIG.trust, warnings, "trust", TRUSTS) as Trust,
		interfaces: parseInterfaces(obj.interfaces, warnings),
		port: num(obj.port, DEFAULT_CONFIG.port, warnings, "port", 1, 65535),
		tls: {
			cert: str(tlsRaw.cert, DEFAULT_CONFIG.tls.cert, warnings, "tls.cert"),
			key: str(tlsRaw.key, DEFAULT_CONFIG.tls.key, warnings, "tls.key"),
		},
		projects: parseProjects(obj.projects, warnings),
		webhook: {
			on: bool(webhookRaw.on, DEFAULT_CONFIG.webhook.on, warnings, "webhook.on"),
			url: str(webhookRaw.url, DEFAULT_CONFIG.webhook.url, warnings, "webhook.url"),
		},
		graceMs: num(obj.graceMs, DEFAULT_CONFIG.graceMs, warnings, "graceMs", 0),
		maxInitialEntries: num(obj.maxInitialEntries, DEFAULT_CONFIG.maxInitialEntries, warnings, "maxInitialEntries", 1),
	};
	return { config, warnings };
}

/**
 * Read and parse the daemon's config. **Never throws**: an unreadable or
 * unparsable file is "no config" (defaults + one warning), the same rule
 * {@link parseConfig} applies to a malformed field.
 *
 * @param path - defaults to {@link configFile}; injectable for tests.
 */
export function loadConfig(path: string = configFile()): ParseResult {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return { config: { ...DEFAULT_CONFIG, tls: { ...DEFAULT_CONFIG.tls }, webhook: { ...DEFAULT_CONFIG.webhook } }, warnings: ["config: no readable config.json — using defaults"] };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { config: { ...DEFAULT_CONFIG, tls: { ...DEFAULT_CONFIG.tls }, webhook: { ...DEFAULT_CONFIG.webhook } }, warnings: ["config: config.json is not valid JSON — using defaults"] };
	}
	return parseConfig(parsed);
}

// ---------------------------------------------------------------------------
// The TLS material (W9: the config names PATHS, so they are READ)
// ---------------------------------------------------------------------------

/**
 * The PEM strings `Bun.serve` actually takes. `tls.cert`/`tls.key` in the config
 * are **file paths** (`config.example.json`'s own comment says so), and nothing
 * read them: the path strings went to `Bun.serve` verbatim, so a correct config
 * failed at bind with a PEM parser error instead of a named refusal.
 */
export interface TlsMaterial {
	cert: string;
	key: string;
}

export type TlsMaterialResult =
	| { ok: true; tls: TlsMaterial }
	| { ok: false; code: "lan-tls-unreadable-tls"; reason: string; firewallHint?: string };

/**
 * Read the two files a `lan-tls` config names into PEM strings.
 *
 * Only called when `trust === "lan-tls"` (`resolveBind` has already refused an
 * empty cert/key by then). The reader is injected so the suite pins the
 * read/refusal split without touching a real key file; an unreadable file is a
 * NAMED refusal carrying the field and the errno, never a parse error from the
 * TLS layer minutes later.
 */
export function readTlsPem(config: Config, readFile: (path: string) => string = (path) => readFileSync(path, "utf8")): TlsMaterialResult {
	let cert: string | undefined;
	let key: string | undefined;
	for (const field of ["cert", "key"] as const) {
		const path = config.tls[field].trim();
		let pem: string;
		try {
			pem = readFile(path);
		} catch (err) {
			const code = (err as NodeJS.ErrnoException)?.code;
			return {
				ok: false,
				code: "lan-tls-unreadable-tls",
				reason: `tls.${field} names "${path}", which cannot be read${code ? ` (${code})` : ""} — refusing to serve a token-guarded service as plaintext on a LAN`,
				firewallHint: firewallRule(config.port),
			};
		}
		if (pem.trim() === "") {
			return {
				ok: false,
				code: "lan-tls-unreadable-tls",
				reason: `tls.${field} ("${path}") is empty — refusing to serve a token-guarded service without a certificate`,
				firewallHint: firewallRule(config.port),
			};
		}
		if (field === "cert") cert = pem;
		else key = pem;
	}
	return { ok: true, tls: { cert: cert!, key: key! } };
}

// ---------------------------------------------------------------------------
// The bind guard (D2's anti-goal, as data)
// ---------------------------------------------------------------------------

/**
 * The wildcard ADDRESSES `Bun.serve` accepts — listing one explicitly in
 * `interfaces` is the owner's opt-in to bind every interface (2026-12-18).
 */
const WILDCARD_ADDRESSES: ReadonlySet<string> = new Set(["0.0.0.0", "::", "[::]"]);

/**
 * The non-address spellings of "bind everything": not bindable hostnames, so
 * resolveBind refuses them with a named reason.
 */
const NON_ADDRESS_WILDCARDS: ReadonlySet<string> = new Set(["*", "all", ""]);

/** A wildcard is any spelling of "bind everything", case-insensitively. */
export function isWildcardBind(host: string): boolean {
	const h = host.trim().toLowerCase();
	return WILDCARD_ADDRESSES.has(h) || NON_ADDRESS_WILDCARDS.has(h);
}

/** The resolved listener: what `Bun.serve` is handed, plus the TLS decision. */
export interface Bind {
	hosts: string[];
	port: number;
	tls: boolean;
	trust: Trust;
}

export type BindDecision =
	| { ok: true; bind: Bind; note: string }
	| { ok: false; code: "wildcard-bind" | "lan-tls-missing-tls"; reason: string; firewallHint?: string };

/**
 * The elevated firewall step `lan-tls` prints when it refuses (D2). The daemon
 * does not run it — it needs elevation — it surfaces the exact scoped command so
 * the operator runs one command, not a search.
 */
export function firewallRule(port: number): string {
	return `New-NetFirewallRule -DisplayName "pi-web ${port}" -Direction Inbound -Action Allow -Protocol TCP -LocalPort ${port} -Profile Private`;
}

/**
 * Decide the bind. A wildcard ADDRESS (0.0.0.0, ::, [::]) listed explicitly is
 * allowed (owner opt-in, 2026-12-18); the non-address wildcard spellings are
 * refused, and `lan-tls` without cert+key refuses. On `mesh` with no interface
 * configured, binds loopback (the local-development shape); with interfaces
 * configured, binds those.
 */
export function resolveBind(config: Config): BindDecision {
	const tls = config.trust === "lan-tls";

	for (const iface of config.interfaces) {
		if (NON_ADDRESS_WILDCARDS.has(iface.trim().toLowerCase())) {
			return {
				ok: false,
				code: "wildcard-bind",
				reason: `"${iface}" is not a bindable hostname — use a concrete IP (or "0.0.0.0" to bind every interface)`,
			};
		}
	}

	if (tls && (config.tls.cert.trim() === "" || config.tls.key.trim() === "")) {
		return {
			ok: false,
			code: "lan-tls-missing-tls",
			reason: 'trust "lan-tls" requires tls.cert and tls.key — refusing to serve a token-guarded service as plaintext on a LAN',
			firewallHint: firewallRule(config.port),
		};
	}

	const hosts = config.interfaces.length > 0 ? [...config.interfaces] : ["127.0.0.1"];
	const wildcard = hosts.some((h) => WILDCARD_ADDRESSES.has(h.trim().toLowerCase()));
	return {
		ok: true,
		bind: { hosts, port: config.port, tls, trust: config.trust },
		note:
			config.interfaces.length > 0
				? `binding ${hosts.join(", ")}:${config.port}${tls ? " (TLS)" : ""}${wildcard ? " — ALL INTERFACES (explicit wildcard; the token is root-equivalent)" : ""}`
				: `no interface configured: binding loopback 127.0.0.1:${config.port}${tls ? " (TLS)" : ""}`,
	};
}