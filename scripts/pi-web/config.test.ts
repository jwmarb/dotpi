/**
 * Tests for scripts/pi-web/config.ts — load-safety and the bind guard (D2).
 *
 * Two contracts, both pure:
 *
 *   - **load-safe** (`parseConfig`/`loadConfig`): never throws; a malformed
 *     field (or a non-object file, a bad-JSON file, a missing file) falls back
 *     to that field's default and yields exactly the warnings for what fell
 *     back. A daemon that refuses to start on a typo is the failure this pins
 *     out.
 *   - **the bind guard** (`resolveBind`): a wildcard ADDRESS (0.0.0.0, ::, [::])
 *     listed explicitly is ALLOWED (owner opt-in 2026-12-18, reversing D2's
 *     refusal); the non-address spellings (`*`, `all`, empty) are refused; and
 *     `lan-tls` without cert+key is refused with the scoped firewall command in
 *     hand. These are the plan's anti-goal proofs, asserted as data.
 *
 * `loadConfig` reads a real temp file (no `mock.module`) so the suite stays in
 * check.sh's grouped run.
 *
 * Run from the repo root: `bun test scripts/pi-web/config.test.ts`
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";

import { DEFAULT_CONFIG, firewallRule, isWildcardBind, loadConfig, parseConfig, readTlsPem, resolveBind } from "./config.js";
import type { Config } from "./config.js";

/** A config built over the defaults, for the bind tests. */
const cfg = (over: Partial<Config> = {}): Config => ({
	...DEFAULT_CONFIG,
	tls: { ...DEFAULT_CONFIG.tls },
	webhook: { ...DEFAULT_CONFIG.webhook },
	...over,
});

const dir = mkdtempSync(join(tmpdir(), "piweb-config-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("parseConfig: load-safe (never throws, defaults + warnings)", () => {
	test("an empty object is exactly the defaults, no warnings", () => {
		const { config, warnings } = parseConfig({});
		expect(config).toEqual(DEFAULT_CONFIG);
		expect(warnings).toEqual([]);
	});

	test("a valid object round-trips every field", () => {
		const { config, warnings } = parseConfig({
			trust: "lan-tls",
			interfaces: ["100.64.1.2", "Pangolin"],
			port: 9000,
			tls: { cert: "c.pem", key: "k.pem" },
			projects: [{ name: "app", path: "/srv/app", trusted: true }],
			webhook: { on: true, url: "https://ntfy.sh/x" },
			graceMs: 30000,
			maxInitialEntries: 50,
		});
		expect(warnings).toEqual([]);
		expect(config.trust).toBe("lan-tls");
		expect(config.interfaces).toEqual(["100.64.1.2", "Pangolin"]);
		expect(config.port).toBe(9000);
		expect(config.tls).toEqual({ cert: "c.pem", key: "k.pem" });
		expect(config.projects).toEqual([{ name: "app", path: "/srv/app", trusted: true }]);
		expect(config.webhook).toEqual({ on: true, url: "https://ntfy.sh/x" });
		expect(config.graceMs).toBe(30000);
		expect(config.maxInitialEntries).toBe(50);
	});

	test("a malformed port falls back to the default with one warning", () => {
		const { config, warnings } = parseConfig({ port: "not-a-number" });
		expect(config.port).toBe(DEFAULT_CONFIG.port);
		expect(warnings.some((w) => w.includes("port"))).toBe(true);
	});

	test("an out-of-range port (0, 70000) falls back", () => {
		expect(parseConfig({ port: 0 }).config.port).toBe(DEFAULT_CONFIG.port);
		expect(parseConfig({ port: 70000 }).config.port).toBe(DEFAULT_CONFIG.port);
	});

	test("an unknown trust value falls back to mesh", () => {
		const { config, warnings } = parseConfig({ trust: "public-internet" });
		expect(config.trust).toBe("mesh");
		expect(warnings.some((w) => w.includes("trust"))).toBe(true);
	});

	test("a non-object file (array, string, null) is 'no config': defaults + one warning", () => {
		for (const raw of [[1, 2, 3], "hello", 42, true]) {
			const { config, warnings } = parseConfig(raw);
			expect(config).toEqual(DEFAULT_CONFIG);
			expect(warnings.length).toBe(1);
		}
	});

	test("unknown keys are ignored silently (the template annotates with _comment_*)", () => {
		const { config, warnings } = parseConfig({ _comment: "hi", port: 9000, bogus: { nested: true } });
		expect(config.port).toBe(9000);
		expect(warnings).toEqual([]);
	});

	test("a malformed interfaces/webhook/projects shape falls back, never throws", () => {
		expect(parseConfig({ interfaces: "Pangolin" }).config.interfaces).toEqual([]);
		expect(parseConfig({ webhook: "https://x" }).config.webhook).toEqual({ on: false, url: "" });
		expect(parseConfig({ projects: "nope" }).config.projects).toEqual([]);
	});

	test("a project entry with no path is dropped, one with a path keeps a defaulted name", () => {
		const { config, warnings } = parseConfig({ projects: [{ name: "x" }, { path: "/srv/y" }] });
		expect(config.projects).toEqual([{ name: "/srv/y", path: "/srv/y", trusted: false }]);
		expect(warnings.some((w) => w.includes("projects"))).toBe(true);
	});
});

describe("loadConfig: reads a real file, never throws", () => {
	test("valid JSON on disk parses", () => {
		const file = join(dir, "good.json");
		writeFileSync(file, JSON.stringify({ port: 9100, trust: "mesh" }));
		const { config, warnings } = loadConfig(file);
		expect(config.port).toBe(9100);
		expect(warnings).toEqual([]);
	});

	test("malformed JSON on disk → defaults + a warning, no throw", () => {
		const file = join(dir, "bad.json");
		writeFileSync(file, "{ this is not json ");
		const { config, warnings } = loadConfig(file);
		expect(config).toEqual(DEFAULT_CONFIG);
		expect(warnings.length).toBe(1);
	});

	test("a missing file → defaults + a warning (the daemon's first run has no config)", () => {
		const { config, warnings } = loadConfig(join(dir, "does-not-exist.json"));
		expect(config).toEqual(DEFAULT_CONFIG);
		expect(warnings.length).toBe(1);
	});
});

describe("resolveBind: the bind guard (D2; wildcard-address opt-in 2026-12-18)", () => {
	test("0.0.0.0 is ALLOWED when listed explicitly — the owner's opt-in (2026-12-18, reversing D2)", () => {
		const d = resolveBind(cfg({ interfaces: ["0.0.0.0"] }));
		expect(d.ok).toBe(true);
		if (!d.ok) throw new Error("unreachable");
		expect(d.bind.hosts).toEqual(["0.0.0.0"]);
		expect(d.note).toContain("ALL INTERFACES");
	});

	test("the address wildcards :: and [::] are allowed; the non-address spellings are refused", () => {
		for (const host of ["::", "[::]"]) {
			const d = resolveBind(cfg({ interfaces: [host] }));
			expect(d.ok).toBe(true);
		}
		for (const host of ["*", "all", ""]) {
			const d = resolveBind(cfg({ interfaces: [host] }));
			expect(d.ok).toBe(false);
			if (d.ok) throw new Error(`unreachable for ${host}`);
			expect(d.code).toBe("wildcard-bind");
		}
	});

	test("a non-address wildcard hidden among valid interfaces still refuses", () => {
		const d = resolveBind(cfg({ interfaces: ["100.64.1.2", "*"] }));
		expect(d.ok).toBe(false);
	});

	test("lan-tls without cert+key refuses to start, and carries the scoped firewall rule", () => {
		const d = resolveBind(cfg({ trust: "lan-tls", interfaces: ["10.13.32.4"], tls: { cert: "", key: "" } }));
		expect(d.ok).toBe(false);
		if (d.ok) throw new Error("unreachable");
		expect(d.code).toBe("lan-tls-missing-tls");
		expect(d.firewallHint).toBe('New-NetFirewallRule -DisplayName "pi-web 8791" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8791 -Profile Private');
		// Scoped: the port and the private profile, nothing broader.
		expect(d.firewallHint).toContain("-LocalPort 8791");
		expect(d.firewallHint).toContain("-Profile Private");
	});

	test("lan-tls with only one of cert/key still refuses", () => {
		expect(resolveBind(cfg({ trust: "lan-tls", tls: { cert: "c", key: "" } })).ok).toBe(false);
		expect(resolveBind(cfg({ trust: "lan-tls", tls: { cert: "", key: "k" } })).ok).toBe(false);
	});

	test("lan-tls WITH cert+key binds the named interface over TLS", () => {
		const d = resolveBind(cfg({ trust: "lan-tls", interfaces: ["10.13.32.4"], tls: { cert: "c", key: "k" } }));
		expect(d.ok).toBe(true);
		if (!d.ok) throw new Error("unreachable");
		expect(d.bind.hosts).toEqual(["10.13.32.4"]);
		expect(d.bind.tls).toBe(true);
	});

	test("mesh with no interface binds loopback only (never a wildcard)", () => {
		const d = resolveBind(cfg({ trust: "mesh", interfaces: [] }));
		expect(d.ok).toBe(true);
		if (!d.ok) throw new Error("unreachable");
		expect(d.bind.hosts).toEqual(["127.0.0.1"]);
		expect(d.bind.tls).toBe(false);
	});

	test("mesh with a named Pangolin interface binds that address, plaintext (accepted in-tunnel)", () => {
		const d = resolveBind(cfg({ trust: "mesh", interfaces: ["100.64.1.2"] }));
		expect(d.ok).toBe(true);
		if (!d.ok) throw new Error("unreachable");
		expect(d.bind.hosts).toEqual(["100.64.1.2"]);
		expect(d.bind.tls).toBe(false);
		expect(d.bind.port).toBe(DEFAULT_CONFIG.port);
	});
});

describe("isWildcardBind (the guard's predicate)", () => {
	test("wildcard spellings are wildcards", () => {
		for (const h of ["0.0.0.0", "::", "[::]", "*", "all", "", " 0.0.0.0 "]) expect(isWildcardBind(h)).toBe(true);
	});
	test("concrete addresses are not", () => {
		for (const h of ["127.0.0.1", "100.64.1.2", "10.13.32.4", "Pangolin", "::1"]) expect(isWildcardBind(h)).toBe(false);
	});
});

describe("firewallRule (the elevated operator step, scoped)", () => {
	test("scoped to the port and the private profile", () => {
		expect(firewallRule(8791)).toContain("-LocalPort 8791");
		expect(firewallRule(8791)).toContain("-Profile Private");
		expect(firewallRule(9000)).toContain("-LocalPort 9000");
	});
});
describe("readTlsPem (W9: the config names PATHS, so they are read)", () => {
	const tlsCfg = (cert: string, key: string): Config => cfg({ trust: "lan-tls", tls: { cert, key } });
	/** A dir that exists and holds neither file. */
	const tempDir = mkdtempSync(join(tmpdir(), "pi-web-tls-"));

	test("both files are READ and their PEM strings pass through, in order", () => {
		const read = new Map<string, string>([
			["C:\\cert.pem", "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----"],
			["C:\\key.pem", "-----BEGIN PRIVATE KEY-----\nBBBB\n-----END PRIVATE KEY-----"],
		]);
		const asked: string[] = [];
		const r = readTlsPem(tlsCfg("C:\\cert.pem", "C:\\key.pem"), (path) => {
			asked.push(path);
			return read.get(path)!;
		});
		expect(r.ok).toBe(true);
		expect(asked).toEqual(["C:\\cert.pem", "C:\\key.pem"]);
		if (r.ok) {
			expect(r.tls.cert).toBe(read.get("C:\\cert.pem"));
			expect(r.tls.key).toBe(read.get("C:\\key.pem"));
		}
	});

	test("an unreadable path is a NAMED refusal carrying the field, the path and the errno", () => {
		const r = readTlsPem(tlsCfg("C:\\cert.pem", "C:\\key.pem"), () => {
			throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
		});
		expect(r.ok).toBe(false);
		if (!r.ok) {
			expect(r.code).toBe("lan-tls-unreadable-tls");
			expect(r.reason).toContain("tls.cert");
			expect(r.reason).toContain("C:\\cert.pem");
			expect(r.reason).toContain("ENOENT");
			expect(r.firewallHint).toBe(firewallRule(DEFAULT_CONFIG.port));
		}
	});

	test("an empty PEM file refuses too — an empty cert is not a certificate", () => {
		const r = readTlsPem(tlsCfg("C:\\cert.pem", "C:\\key.pem"), (path) => (path.endsWith("key.pem") ? "" : "-----BEGIN CERTIFICATE-----"));
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.reason).toContain("tls.key");
	});

	test("the default reader reads the real filesystem (a missing file refuses, it does not throw)", () => {
		const r = readTlsPem(tlsCfg(join(tempDir, "absent-cert.pem"), join(tempDir, "absent-key.pem")));
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.code).toBe("lan-tls-unreadable-tls");
	});
});
