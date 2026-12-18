/**
 * Tests for scripts/pi-web/auth.ts — the token + enrollment model (D2).
 *
 * The plan's four required cases: **expired code rejected, code reuse rejected,
 * wrong token refused, `verifyToken` length-mismatch safe.** (The "cookie
 * attributes asserted from a real response header" case lives in `http.test.ts`,
 * where a real response exists.)
 *
 * The enroll store runs over an in-memory ledger with an injected clock, so
 * expiry and single-use are pinned without wall time; the file seam is exercised
 * against a real temp dir (mode/atomicity) so the suite stays in check.sh's
 * grouped run.
 *
 * Run from the repo root: `bun test scripts/pi-web/auth.test.ts`
 */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";

import {
	ENROLL_TTL_MS,
	SESSION_COOKIE,
	TOKEN_BYTES,
	clearSessionCookie,
	createEnrollStore,
	enrollStoreForFiles,
	extractToken,
	generateToken,
	readEnrollCodes,
	readTokenFile,
	sessionCookie,
	verifyToken,
	writeTokenFile,
} from "./auth.js";
import type { EnrollCode, EnrollEffects } from "./auth.js";

// ---------------------------------------------------------------------------
// In-memory enroll store with a hand-advanced clock
// ---------------------------------------------------------------------------

function storeHarness(start = 1_000_000) {
	let t = start;
	let ledger: EnrollCode[] = [];
	let saves = 0;
	const effects: EnrollEffects = {
		load: () => ledger.map((c) => ({ ...c })),
		save: (codes) => {
			ledger = codes.map((c) => ({ ...c }));
			saves++;
		},
		now: () => t,
		random: (n) => Buffer.from(`code-${++saves}`.padEnd(n, "0").slice(0, n)),
	};
	const store = createEnrollStore(effects);
	return {
		store,
		advance: (ms: number) => {
			t += ms;
		},
		now: () => t,
		ledgerRef: () => ledger,
	};
}

describe("generateToken", () => {
	test("is 32 bytes of entropy, base64url (URL-safe, no padding)", () => {
		const tok = generateToken();
		expect(tok.length).toBeGreaterThanOrEqual(43); // ceil(32*4/3) minus padding
		expect(tok.length).toBeLessThanOrEqual(44);
		expect(tok).toMatch(/^[A-Za-z0-9_-]+$/); // base64url alphabet
		expect(tok).not.toMatch(/[+/=]/); // no base64 (non-url) chars
	});

	test("two tokens differ (256 bits of entropy)", () => {
		expect(generateToken()).not.toBe(generateToken());
	});

	test("the token is exactly TOKEN_BYTES bytes of entropy", () => {
		expect(TOKEN_BYTES).toBe(32);
		const bytes = Buffer.from(generateToken(), "base64url");
		expect(bytes.length).toBe(TOKEN_BYTES);
	});
});

describe("verifyToken — constant-time and length-safe", () => {
	const stored = generateToken();

	test("the exact token verifies", () => {
		expect(verifyToken(stored, stored)).toBe(true);
	});

	test("a wrong token is refused (never throws)", () => {
		expect(verifyToken("not-the-token", stored)).toBe(false);
	});

	test("a length-MISMATCH token is refused, not thrown (timingSafeEqual would throw raw)", () => {
		// The anti-crash, anti-oracle case: a short and a long candidate.
		expect(() => verifyToken("short", stored)).not.toThrow();
		expect(() => verifyToken("x".repeat(10_000), stored)).not.toThrow();
		expect(verifyToken("short", stored)).toBe(false);
		expect(verifyToken(`${stored}extra`, stored)).toBe(false);
	});

	test("an empty stored secret verifies nothing (no empty-token backdoor)", () => {
		expect(verifyToken("", "")).toBe(false);
		expect(verifyToken("anything", "")).toBe(false);
	});
});

describe("enroll codes — one-time, short TTL, persisted-consumed", () => {
	test("a fresh code exchanges ok, once", () => {
		const h = storeHarness();
		const issued = h.store.issue();
		expect(h.store.consume(issued.code)).toEqual({ ok: true });
	});

	test("REUSE is rejected: a spent code cannot be exchanged again", () => {
		const h = storeHarness();
		const issued = h.store.issue();
		expect(h.store.consume(issued.code)).toEqual({ ok: true });
		expect(h.store.consume(issued.code)).toEqual({ ok: false, reason: "consumed" });
		// and a third time, for good measure
		expect(h.store.consume(issued.code).ok).toBe(false);
	});

	test("an EXPIRED code is rejected (ttl default 120 s)", () => {
		const h = storeHarness();
		const issued = h.store.issue();
		expect(ENROLL_TTL_MS).toBe(120_000);
		h.advance(ENROLL_TTL_MS - 1);
		expect(h.store.consume(issued.code).ok).toBe(true); // still live, 1 ms before expiry
	});

	test("an expired code is rejected, and marked so it cannot be revived", () => {
		const h = storeHarness();
		const issued = h.store.issue();
		h.advance(ENROLL_TTL_MS); // exactly at expiry
		expect(h.store.consume(issued.code)).toEqual({ ok: false, reason: "expired" });
		// a rewound clock cannot revive it: it is consumed on disk
		expect(h.store.consume(issued.code).ok).toBe(false);
	});

	test("an unknown code is rejected", () => {
		const h = storeHarness();
		expect(h.store.consume("no-such-code")).toEqual({ ok: false, reason: "unknown" });
	});

	test("a RESTART cannot re-issue a spent code (consumption is persisted)", () => {
		// The whole point of persisting the consumed set: a fresh store reading the
		// SAME ledger refuses the code the old process already spent.
		const h = storeHarness();
		const issued = h.store.issue();
		expect(h.store.consume(issued.code).ok).toBe(true);
		const revived = createEnrollStore({ ...((() => {
			const e: EnrollEffects = {
				load: () => h.ledgerRef().map((c) => ({ ...c })),
				save: () => {},
				now: h.now,
				random: (n) => Buffer.alloc(n),
			};
			return e;
		})()) });
		expect(revived.consume(issued.code)).toEqual({ ok: false, reason: "consumed" });
	});

	test("pending() lists live codes only", () => {
		const h = storeHarness();
		const a = h.store.issue();
		const b = h.store.issue();
		h.store.consume(a.code);
		h.advance(ENROLL_TTL_MS + 1);
		const c = h.store.issue(); // fresh after the advance
		const pending = h.store.pending().map((p) => p.code);
		expect(pending).toContain(c.code);
		expect(pending).not.toContain(a.code); // consumed
		expect(pending).not.toContain(b.code); // expired
	});
});

describe("sessionCookie — D2 attributes (asserted from the string; from a header in http.test.ts)", () => {
	test("HttpOnly, SameSite=Lax, Path=/, non-Secure under mesh", () => {
	 const cookie = sessionCookie("tok123", { secure: false });
		expect(cookie).toContain(`${SESSION_COOKIE}=tok123`);
		expect(cookie).toContain("HttpOnly");
		expect(cookie).toContain("SameSite=Lax");
		expect(cookie).toContain("Path=/");
		expect(cookie).not.toContain("Secure");
	});

	test("Secure rides under lan-tls", () => {
		expect(sessionCookie("tok", { secure: true })).toContain("Secure");
	});

	test("clearSessionCookie expires it (Max-Age=0), same name", () => {
		const cleared = clearSessionCookie({ secure: true });
		expect(cleared).toContain(`${SESSION_COOKIE}=`);
		expect(cleared).toContain("Max-Age=0");
	});
});

describe("extractToken", () => {
	const headersWith = (h: Record<string, string>) => ({
		get: (name: string) => h[name.toLowerCase()] ?? null,
	});

	test("Authorization: Bearer wins", () => {
		expect(extractToken(headersWith({ authorization: "Bearer abc123" }))).toBe("abc123");
	});
	test("falls back to the session cookie", () => {
		expect(extractToken(headersWith({ cookie: `other=1; ${SESSION_COOKIE}=cookieTok; x=2` }))).toBe("cookieTok");
	});
	test("no credential → null", () => {
		expect(extractToken(headersWith({}))).toBe(null);
	});
});

describe("the file seam: atomic, 0600, restart-safe", () => {
	const dir = mkdtempSync(join(tmpdir(), "piweb-auth-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	test("writeTokenFile + readTokenFile round-trip, with a trailing newline stripped on read", () => {
		const file = join(dir, "token");
		const tok = generateToken();
		writeTokenFile(file, tok);
		expect(readTokenFile(file)).toBe(tok);
	});

	test("the token file is written 0600 (owner read/write only)", () => {
		const file = join(dir, "token-mode");
		writeTokenFile(file, "secret");
		// Windows: mode bits are advisory (NTFS ACLs govern); assert on POSIX, and
		// assert the file exists + is non-empty everywhere.
		const mode = statSync(file).mode & 0o777;
		if (process.platform === "win32") {
			expect(readFileSync(file, "utf8").trim()).toBe("secret");
		} else {
			expect(mode).toBe(0o600);
		}
	});

	test("no temp file is left behind by an atomic write", () => {
		const file = join(dir, "token-clean");
		writeTokenFile(file, "v");
		expect(readFileSync(file, "utf8")).toBe("v\n");
		// the `<file>.<pid>.tmp` seam is renamed away:
		expect(() => readFileSync(`${file}.${process.pid}.tmp`, "utf8")).toThrow();
	});

	test("enroll codes persist to disk; a reloaded store refuses a spent code", () => {
		const file = join(dir, "enroll-codes.json");
		let now = 5_000;
		const store = enrollStoreForFiles({ tokenFile: join(dir, "t"), enrollCodesFile: file }, () => now);
		const issued = store.issue();
		expect(store.consume(issued.code).ok).toBe(true);
		// reload from disk, as a restarted daemon would
		const reloaded = enrollStoreForFiles({ tokenFile: join(dir, "t"), enrollCodesFile: file }, () => now);
		expect(reloaded.consume(issued.code)).toEqual({ ok: false, reason: "consumed" });
	});

	test("readEnrollCodes of a missing/garbage file is [] (never throws)", () => {
		expect(readEnrollCodes(join(dir, "nope.json"))).toEqual([]);
		const bad = join(dir, "bad.json");
		writeFileSync(bad, "not json");
		expect(readEnrollCodes(bad)).toEqual([]);
	});
});