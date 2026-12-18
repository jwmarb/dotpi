/**
 * auth — the token and enrollment model (design D2).
 *
 * The token is **root-equivalent**: it drives pi's bash tool, so it is an admin
 * password, and the whole module is written to that standard. Four rules:
 *
 *   1. **The long-lived token never sits in a URL.** It is 32 random bytes
 *      (base64url), written 0600 and atomically (the `lib/settings.ts`
 *      `<file>.<pid>.tmp` + `renameSync` shape). The browser gets it once, as an
 *      `HttpOnly; SameSite=Lax` cookie set by the enrollment-code exchange —
 *      `HttpOnly` so a page script cannot read it, `SameSite=Lax` so a cross-
 *      site link cannot carry it. Under `lan-tls` the cookie is `Secure`.
 *   2. **Enrollment is a one-time code, not the token.** `issueEnrollCode`
 *      mints a short-lived code (ttl 120 s) that the host prints as a QR; the
 *      phone exchanges it for the cookie. The code is **single-use and its
 *      consumed state is persisted**, so a daemon restart cannot re-issue a
 *      code the phone already spent — the whole point of "one-time".
 *   3. **`verifyToken` is constant-time and length-safe.** `crypto.timingSafeEqual`
 *      THROWS on a length mismatch, so a naive `verifyToken` is a crash (and a
 *      length oracle) on the first wrong-length token. Both sides are hashed
 *      first, which makes the compare fixed-length and the token value
 *      non-length-revealing.
 *   4. **No secret logging.** Nothing here logs a token, a code, or a cookie;
 *      the effects' `log` receives only names and outcomes.
 *
 * Effects are injectable (`random`, `now`, the two files), so the suite pins
 * expiry, reuse, and the timing-safe compare with no wall clock and no real
 * state dir.
 *
 * @module scripts/pi-web/auth
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// ---------------------------------------------------------------------------
// The long-lived token
// ---------------------------------------------------------------------------

/** Bytes of entropy in the bearer token (256-bit; the token is root-equivalent). */
export const TOKEN_BYTES = 32;

/** Generate a token: 32 random bytes, base64url (URL-safe, no padding). */
export function generateToken(random: (n: number) => Buffer = randomBytes): string {
	return random(TOKEN_BYTES).toString("base64url");
}

/**
 * Compare a presented token to the stored one in constant time, safely.
 *
 * `timingSafeEqual` throws on a length mismatch — so a wrong-length token, the
 * FIRST thing an attacker sends, would crash the request handler and leak the
 * token's length. Hashing both sides to a fixed 32 bytes first makes the compare
 * fixed-length and removes the oracle; a mismatched token never reaches a
 * length-sensitive path.
 */
export function verifyToken(candidate: string, stored: string): boolean {
	if (typeof candidate !== "string" || typeof stored !== "string") return false;
	if (stored.length === 0) return false;
	const a = createHash("sha256").update(candidate, "utf8").digest();
	const b = createHash("sha256").update(stored, "utf8").digest();
	return timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------
// Enrollment codes (one-time, short TTL, persisted-consumed)
// ---------------------------------------------------------------------------

/** One-time enrollment code lifetime (D2). Long enough to scan a QR, short enough to expire. */
export const ENROLL_TTL_MS = 120_000;

/** Bytes of entropy in a one-time code. */
const CODE_BYTES = 24;

/** A persisted enrollment code and its fate. */
export interface EnrollCode {
	readonly code: string;
	readonly createdAt: number;
	readonly expiresAt: number;
	readonly consumed: boolean;
}

export type ExchangeResult =
	| { ok: true }
	| { ok: false; reason: "unknown" | "expired" | "consumed" };

/**
 * The enrollment-code ledger: a set of codes persisted to `enrollCodesFile` so
 * that a **daemon restart cannot re-issue a spent code**. Single-use is enforced
 * on read, not on a promise: `consume` flips the flag and writes before the
 * caller sees `ok`.
 *
 * The store keeps consumed codes (it never deletes on consume) — a consumed
 * code that were dropped from disk would read as `unknown` on the next
 * exchange, and a re-minted identical code would then be accepted. Expired
 * consumed entries are pruned only by {@link prune}, which the daemon may call
 * on a schedule; pruning is optional hygiene, never a security dependency.
 */
export interface EnrollStore {
	/** Mint a code, persist it, return it. */
	issue(opts?: { ttlMs?: number }): EnrollCode;
	/** Spend a code: single-use. A second exchange of the same code is `consumed`. */
	consume(code: string): ExchangeResult;
	/** The live (unexpired, unconsumed) codes. */
	pending(): EnrollCode[];
	/** Drop entries older than their expiry. Optional. */
	prune(): number;
}

export interface EnrollEffects {
	/** Read the persisted codes; `[]`/`null` when absent. */
	load(): EnrollCode[];
	/** Persist the whole set atomically. */
	save(codes: readonly EnrollCode[]): void;
	now(): number;
	random(n: number): Buffer;
}

export function createEnrollStore(effects: EnrollEffects): EnrollStore {
	const read = (): EnrollCode[] => {
		const raw = effects.load();
		return Array.isArray(raw) ? raw.filter((c) => c && typeof c.code === "string") : [];
	};

	return {
		issue(opts = {}) {
			const ttl = opts.ttlMs ?? ENROLL_TTL_MS;
			const now = effects.now();
			const code: EnrollCode = {
				code: effects.random(CODE_BYTES).toString("base64url"),
				createdAt: now,
				expiresAt: now + ttl,
				consumed: false,
			};
			saveAll([...read(), code], effects);
			return code;
		},
		consume(codeStr) {
			const codes = read();
			const idx = codes.findIndex((c) => c.code === codeStr);
			if (idx === -1) return { ok: false, reason: "unknown" };
			const entry = codes[idx]!;
			if (entry.consumed) return { ok: false, reason: "consumed" };
			if (effects.now() >= entry.expiresAt) {
				// Expired: mark consumed so the code can never be revived.
				codes[idx] = { ...entry, consumed: true };
				saveAll(codes, effects);
				return { ok: false, reason: "expired" };
			}
			codes[idx] = { ...entry, consumed: true };
			saveAll(codes, effects); // persist the consume BEFORE returning ok (restart-safe)
			return { ok: true };
		},
		pending() {
			const now = effects.now();
			return read().filter((c) => !c.consumed && now < c.expiresAt);
		},
		prune() {
			const now = effects.now();
			const codes = read();
			const kept = codes.filter((c) => now < c.expiresAt);
			if (kept.length !== codes.length) saveAll(kept, effects);
			return codes.length - kept.length;
		},
	};
}

function saveAll(codes: readonly EnrollCode[], effects: EnrollEffects): void {
	effects.save(codes);
}

// ---------------------------------------------------------------------------
// The session cookie (D2: HttpOnly, SameSite=Lax, Secure under lan-tls)
// ---------------------------------------------------------------------------

/** The cookie name. Not a secret; the value is. */
export const SESSION_COOKIE = "pi_web_token";

/**
 * Build the `Set-Cookie` header value for the session token.
 *
 * `Secure` rides only under `lan-tls`: a `Secure` cookie over the plaintext
 * mesh tunnel would never be set (the browser requires a secure context), so
 * the flag is bound to TLS, not to a preference.
 */
export function sessionCookie(token: string, opts: { secure: boolean; maxAgeSec?: number }): string {
	const parts = [
		`${SESSION_COOKIE}=${token}`,
		"HttpOnly",
		"SameSite=Lax",
		"Path=/",
		`Max-Age=${opts.maxAgeSec ?? 31_536_000}`, // a year; the token is long-lived by design
	];
	if (opts.secure) parts.push("Secure");
	return parts.join("; ");
}

/** Clear the session cookie (Max-Age=0). Same attributes so the browser matches it. */
export function clearSessionCookie(opts: { secure: boolean }): string {
	return sessionCookie("", { secure: opts.secure, maxAgeSec: 0 });
}

/**
 * Read a token off a request: the `Authorization: Bearer` header first (the
 * daemon's own scripts and the curl probe), then the session cookie (the
 * browser). Returns the raw candidate; verification is {@link verifyToken}'s.
 */
export function extractToken(headers: { get(name: string): string | null }): string | null {
	const auth = headers.get("authorization");
	if (auth) {
		const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
		if (m && m[1]!.length > 0) return m[1]!;
	}
	const cookie = headers.get("cookie");
	if (cookie) {
		for (const part of cookie.split(";")) {
			const eq = part.indexOf("=");
			if (eq === -1) continue;
			if (part.slice(0, eq).trim() === SESSION_COOKIE) {
				const value = part.slice(eq + 1).trim();
				if (value.length > 0) return value;
			}
		}
	}
	return null;
}

// ---------------------------------------------------------------------------
// The file seam (atomic, 0600, no values logged)
// ---------------------------------------------------------------------------

/** The default effects: the real token + enroll-code files in the state dir. */
export interface AuthFiles {
	tokenFile: string;
	enrollCodesFile: string;
}

export function readTokenFile(file: string): string | null {
	try {
		const text = readFileSync(file, "utf8").trim();
		return text.length > 0 ? text : null;
	} catch {
		return null;
	}
}

/**
 * Write the token 0600 and atomically (tmp + rename), the `lib/settings.ts`
 * shape. `chmod` is best-effort on Windows (NTFS ACLs govern, not the mode
 * bits), so it is attempted, not asserted — the atomic rename is the part that
 * always applies.
 */
export function writeTokenFile(file: string, token: string): void {
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	try {
		writeFileSync(tmp, `${token}\n`, { mode: 0o600 });
		try {
			chmodSync(tmp, 0o600);
		} catch {
			// Windows: the mode is advisory; ACLs on the state dir do the real work.
		}
		renameSync(tmp, file);
	} catch (err) {
		try {
			rmSync(tmp, { force: true });
		} catch {
			// litter, not a second failure
		}
		throw err;
	}
}

/** Read the persisted enroll codes; `[]` when absent or unparsable (never throws). */
export function readEnrollCodes(file: string): EnrollCode[] {
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		return Array.isArray(parsed) ? (parsed as EnrollCode[]) : [];
	} catch {
		return [];
	}
}

/** Persist the enroll-code set atomically. Mode 0600: the codes are credentials. */
export function writeEnrollCodes(file: string, codes: readonly EnrollCode[]): void {
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	try {
		writeFileSync(tmp, `${JSON.stringify(codes, null, 2)}\n`, { mode: 0o600 });
		try {
			chmodSync(tmp, 0o600);
		} catch {
			// Windows advisory
		}
		renameSync(tmp, file);
	} catch (err) {
		try {
			rmSync(tmp, { force: true });
		} catch {
			// litter
		}
		throw err;
	}
}

/** The enroll-code store wired to real files. */
export function enrollStoreForFiles(files: AuthFiles, now: () => number = Date.now): EnrollStore {
	return createEnrollStore({
		load: () => readEnrollCodes(files.enrollCodesFile),
		save: (codes) => writeEnrollCodes(files.enrollCodesFile, codes),
		now,
		random: randomBytes,
	});
}