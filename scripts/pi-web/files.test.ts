/**
 * Tests for scripts/pi-web/files.ts — the local read-only file adapter.
 *
 * Root is the Pi pane's cwd; only immediate children are listed, sorted by
 * name; reads are capped at MAX_SINGLE_FRAME_BYTES; `path.resolve`
 * containment plus realpath refuse escapes (including symlinks), and a
 * non-Pi pane is refused before any filesystem read.
 *
 * Run from the repo root: `bun test scripts/pi-web/files.test.ts`
 */
import { afterEach, describe, expect, test } from "bun:test";
import { closeSync, fstatSync, mkdirSync, mkdtempSync, opendirSync, openSync, readSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { MAX_SINGLE_FRAME_BYTES } from "../../agent/extensions/lib/remote-protocol.js";
import type { WorkspacePane } from "./workspace.js";
import { createLocalFileAdapter, fsError, type LocalFs } from "./files.js";

const baseFs: LocalFs = { realpathSync, statSync, openSync, fstatSync, closeSync, readSync, opendirSync };

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function freshRoot(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-web-files-"));
	dirs.push(dir);
	return dir;
}

function pane(cwd: string, kind: WorkspacePane["kind"] = "pi"): WorkspacePane {
	return {
		pane: "w5:p1",
		status: "idle",
		role: "parent",
		label: "",
		name: "",
		cwd,
		sessionPath: "s.jsonl",
		pending: false,
		modalDisabled: false,
		busy: { busy: false, reason: "idle", queueDepth: 0 },
		controls: {} as WorkspacePane["controls"],
		workspaceId: "w5",
		tabId: "w5:t1",
		kind,
	};
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
	try {
		await promise;
	} catch (err) {
		return (err as { code?: unknown }).code as string | undefined;
	}
	return undefined;
}

let CAN_SYMLINK = false;
try {
	const probe = mkdtempSync(join(tmpdir(), "pi-web-symlink-probe-"));
	try {
		symlinkSync(probe, join(probe, "link"), "junction");
		CAN_SYMLINK = true;
	} catch {
		CAN_SYMLINK = false;
	} finally {
		rmSync(probe, { recursive: true, force: true });
	}
} catch {
	CAN_SYMLINK = false;
}
const symlinkTest = CAN_SYMLINK ? test : test.skip;

describe("local file adapter — list", () => {
	test("lists immediate children sorted by name, with directory flags", async () => {
		const root = freshRoot();
		writeFileSync(join(root, "b.txt"), "b");
		writeFileSync(join(root, "a.txt"), "a");
		mkdirSync(join(root, "sub"));
		writeFileSync(join(root, "sub", "inner.txt"), "inner");
		const res = await createLocalFileAdapter().list(pane(root), "");
		expect(res.root).toBe(resolve(root));
		expect(res.entries).toEqual([
			{ name: "a.txt", path: "a.txt", isDirectory: false },
			{ name: "b.txt", path: "b.txt", isDirectory: false },
			{ name: "sub", path: "sub", isDirectory: true },
		]);
	});

	test("lists only immediate children of a subdirectory", async () => {
		const root = freshRoot();
		mkdirSync(join(root, "sub"));
		mkdirSync(join(root, "sub", "nested"));
		writeFileSync(join(root, "sub", "file.txt"), "x");
		const res = await createLocalFileAdapter().list(pane(root), "sub");
		expect(res.entries.map((e) => e.name)).toEqual(["file.txt", "nested"]);
		expect(res.entries.map((e) => e.path)).toEqual([join("sub", "file.txt"), join("sub", "nested")]);
	});
});

describe("local file adapter — read", () => {
	test("reads hello exactly", async () => {
		const root = freshRoot();
		writeFileSync(join(root, "hello.txt"), "hello\n");
		const res = await createLocalFileAdapter().read(pane(root), "hello.txt");
		expect(res).toEqual({ path: resolve(join(root, "hello.txt")), text: "hello\n", truncated: false });
	});

	test("a file over MAX_SINGLE_FRAME_BYTES comes back truncated at the cap", async () => {
		const root = freshRoot();
		writeFileSync(join(root, "big.txt"), "a".repeat(MAX_SINGLE_FRAME_BYTES + 10));
		const res = await createLocalFileAdapter().read(pane(root), "big.txt");
		expect(res.truncated).toBe(true);
		expect(res.text.length).toBe(MAX_SINGLE_FRAME_BYTES);
	});
});

describe("local file adapter — containment", () => {
	for (const rel of ["../outside", "/etc/passwd", "C:\\outside"]) {
		test(`list/read of ${rel} refuse with path-outside-root`, async () => {
			const root = freshRoot();
			writeFileSync(join(root, "hello.txt"), "hello");
			const adapter = createLocalFileAdapter();
			expect(await codeOf(adapter.list(pane(root), rel))).toBe("path-outside-root");
			expect(await codeOf(adapter.read(pane(root), rel))).toBe("path-outside-root");
		});
	}

	symlinkTest("a symlink escaping the root refuses with path-outside-root", async () => {
		const root = freshRoot();
		const outside = freshRoot();
		writeFileSync(join(outside, "secret.txt"), "secret");
		symlinkSync(outside, join(root, "escape"), "junction");
		const adapter = createLocalFileAdapter();
		expect(await codeOf(adapter.read(pane(root), join("escape", "secret.txt")))).toBe("path-outside-root");
		expect(await codeOf(adapter.list(pane(root), "escape"))).toBe("path-outside-root");
	});

	test("a child named ..data is in-root, not an escape", async () => {
		const root = freshRoot();
		writeFileSync(join(root, "..data"), "data");
		mkdirSync(join(root, "..data-dir"));
		const adapter = createLocalFileAdapter();
		const res = await adapter.list(pane(root), "");
		expect(res.entries.map((e) => e.name)).toContain("..data");
		const read = await adapter.read(pane(root), "..data");
		expect(read.text).toBe("data");
	});

	symlinkTest("a symlink entry is reported as isDirectory:false and is not followed during list", async () => {
		const root = freshRoot();
		mkdirSync(join(root, "realdir"));
		writeFileSync(join(root, "realdir", "inner.txt"), "inner");
		symlinkSync(join(root, "realdir"), join(root, "linkdir"), "junction");
		const res = await createLocalFileAdapter().list(pane(root), "");
		expect(res.entries.find((e) => e.name === "linkdir")?.isDirectory).toBe(false);
		// Traversal goes through the contained list/read call, not the entry flag.
		const sub = await createLocalFileAdapter().list(pane(root), "linkdir");
		expect(sub.entries.map((e) => e.name)).toEqual(["inner.txt"]);
	});
	symlinkTest("an escaping symlink to a directory is not flagged as a directory", async () => {
		const root = freshRoot();
		const outside = freshRoot();
		writeFileSync(join(outside, "secret.txt"), "secret");
		symlinkSync(outside, join(root, "escape-dir"), "junction");
		const res = await createLocalFileAdapter().list(pane(root), "");
		expect(res.entries.find((e) => e.name === "escape-dir")?.isDirectory).toBe(false);
	});

	symlinkTest("a directory symlink swapped to an escape after a successful read refuses on the next read", async () => {
		const root = freshRoot();
		const outside = freshRoot();
		mkdirSync(join(root, "realdir"));
		writeFileSync(join(root, "realdir", "inner.txt"), "inside");
		writeFileSync(join(outside, "secret.txt"), "secret");
		symlinkSync(join(root, "realdir"), join(root, "link"), "junction");
		const adapter = createLocalFileAdapter();
		expect((await adapter.read(pane(root), join("link", "inner.txt"))).text).toBe("inside");
		rmSync(join(root, "link"), { recursive: true, force: true });
		symlinkSync(outside, join(root, "link"), "junction");
		expect(await codeOf(adapter.read(pane(root), join("link", "secret.txt")))).toBe("path-outside-root");
	});

	test("a missing path reports not-found, not a raw ENOENT", async () => {
		const root = freshRoot();
		const adapter = createLocalFileAdapter();
		expect(await codeOf(adapter.read(pane(root), "missing.txt"))).toBe("not-found");
		expect(await codeOf(adapter.list(pane(root), "missing-dir"))).toBe("not-found");
	});

	test("a multibyte file over the cap truncates on a codepoint boundary", async () => {
		const root = freshRoot();
		// é is two UTF-8 bytes; the cap is odd/even-sensitive so a byte slice
		// would split a codepoint and emit U+FFFD.
		writeFileSync(join(root, "multi.txt"), "é".repeat(Math.ceil(MAX_SINGLE_FRAME_BYTES / 2) + 10));
		const res = await createLocalFileAdapter().read(pane(root), "multi.txt");
		expect(res.truncated).toBe(true);
		expect(res.text.includes("\uFFFD")).toBe(false);
		expect(Buffer.byteLength(res.text, "utf8")).toBeLessThanOrEqual(MAX_SINGLE_FRAME_BYTES);
		expect(res.text.endsWith("é")).toBe(true);
	});

	test("a non-Pi pane refuses with not-pi-pane before any read", async () => {
		const root = freshRoot();
		writeFileSync(join(root, "hello.txt"), "hello");
		const adapter = createLocalFileAdapter();
		expect(await codeOf(adapter.read(pane(root, "terminal"), "hello.txt"))).toBe("not-pi-pane");
		expect(await codeOf(adapter.list(pane(root, "terminal"), ""))).toBe("not-pi-pane");
	});
});

/**
 * Swap the canonical target on the next stat/open after a realpath of a
 * `link` path — i.e. between `realpathSync` and `statSync`/`openSync`
 * *within one adapter call*. The adapter's fs calls are synchronous, so
 * an external actor cannot interleave; the injected LocalFs is the
 * deterministic seam (production uses the real node:fs).
 */
function swapAfterRealpathFs(swap: () => void): LocalFs {
	let armed = false;
	let fired = false;
	const fire = () => {
		if (armed && !fired) {
			fired = true;
			armed = false;
			swap();
		}
	};
	return {
		...baseFs,
		realpathSync: (p: string, ...rest: unknown[]) => {
			const result = (realpathSync as (...args: unknown[]) => string)(p, ...rest);
			if (p.includes("link")) armed = true;
			return result;
		},
		statSync: (...args: unknown[]) => {
			fire();
			return (statSync as (...a: unknown[]) => unknown)(...args);
		},
		openSync: (...args: unknown[]) => {
			fire();
			return (openSync as (...a: unknown[]) => number)(...args);
		},
	};
}

/** Swap the canonical directory on the first opendirSync — before enumeration within one `list` call. */
function swapAfterOpenFs(swap: () => void): LocalFs {
	let fired = false;
	return {
		...baseFs,
		opendirSync: (...args: unknown[]) => {
			if (!fired) {
				fired = true;
				swap();
			}
			return (opendirSync as (...a: unknown[]) => unknown)(...args);
		},
	};
}

/** Zero the inode on every stat/fstat (bigint or number) — a filesystem that reports ino 0 must fail closed. */
function zeroInoFs(): LocalFs {
	const zero = (st: unknown): unknown => {
		if (st && typeof st === "object") (st as { ino: unknown }).ino = typeof (st as { ino: unknown }).ino === "bigint" ? 0n : 0;
		return st;
	};
	return {
		...baseFs,
		statSync: (...args: unknown[]) => zero((statSync as (...a: unknown[]) => unknown)(...args)),
		fstatSync: (...args: unknown[]) => zero((fstatSync as (...a: unknown[]) => unknown)(...args)),
	};
}

/** Swap the file's content on the first readSync (during the read loop), persistently. */
function swapDuringReadFs(file: string, content: string): LocalFs {
	let fired = false;
	return {
		...baseFs,
		readSync: (...args: unknown[]) => {
			if (!fired) { fired = true; rmSync(file, { force: true }); writeFileSync(file, content); }
			return (readSync as (...a: unknown[]) => unknown)(...args);
		},
	};
}

/** Swap on the first stat (so stat/open see the outside inode), restore on the first fstat. */
function swapAndRestoreFs(swap: () => void, restore: () => void): LocalFs {
	let swapped = false;
	let restored = false;
	return {
		...baseFs,
		statSync: (...args: unknown[]) => {
			if (!swapped) { swapped = true; swap(); }
			return (statSync as (...a: unknown[]) => unknown)(...args);
		},
		fstatSync: (...args: unknown[]) => {
			const st = (fstatSync as (...a: unknown[]) => unknown)(...args);
			if (!restored) { restored = true; restore(); }
			return st;
		},
	};
}

/** Count realpath/open/stat calls made by the adapter. */
function countingFs(counts: { realpath: number; open: number; stat: number }): LocalFs {
	return {
		...baseFs,
		realpathSync: (...args: unknown[]) => { counts.realpath++; return (realpathSync as (...a: unknown[]) => unknown)(...args); },
		openSync: (...args: unknown[]) => { counts.open++; return (openSync as (...a: unknown[]) => unknown)(...args); },
		statSync: (...args: unknown[]) => { counts.stat++; return (statSync as (...a: unknown[]) => unknown)(...args); },
	};
}

/** A Dir whose readSync throws a raw EIO error. */
function eioDirFs(): LocalFs {
	return {
		...baseFs,
		opendirSync: (...args: unknown[]) => {
			const dir = (opendirSync as (...a: unknown[]) => { readSync: () => unknown; closeSync: () => void })(...args);
			return { readSync: () => { throw Object.assign(new Error("EIO: input/output error"), { code: "EIO" }); }, closeSync: () => dir.closeSync() };
		},
	};
}


describe("local file adapter — single-call swaps", () => {
	symlinkTest("a canonical file swapped between realpath and stat refuses within one read call", async () => {
		const root = freshRoot();
		const outside = freshRoot();
		mkdirSync(join(root, "realdir"));
		writeFileSync(join(root, "realdir", "inner.txt"), "inside");
		writeFileSync(join(outside, "inner.txt"), "secret");
		symlinkSync(join(root, "realdir"), join(root, "link"), "junction");
		const swap = () => {
			rmSync(join(root, "realdir"), { recursive: true, force: true });
			symlinkSync(outside, join(root, "realdir"), "junction");
		};
		const adapter = createLocalFileAdapter(swapAfterRealpathFs(swap));
		expect(await codeOf(adapter.read(pane(root), join("link", "inner.txt")))).toBe("path-outside-root");
	});

	symlinkTest("a directory swapped between open and enumeration refuses within one list call", async () => {
		const root = freshRoot();
		const outside = freshRoot();
		mkdirSync(join(root, "realdir"));
		writeFileSync(join(root, "realdir", "inner.txt"), "inside");
		writeFileSync(join(outside, "secret.txt"), "secret");
		symlinkSync(join(root, "realdir"), join(root, "link"), "junction");
		const swap = () => {
			rmSync(join(root, "realdir"), { recursive: true, force: true });
			symlinkSync(outside, join(root, "realdir"), "junction");
		};
		const adapter = createLocalFileAdapter(swapAfterOpenFs(swap));
		expect(await codeOf(adapter.list(pane(root), "link"))).toBe("path-outside-root");
	});

	symlinkTest("a directory swapped between realpath and enumeration (persistent) refuses within one list call", async () => {
		// The post-enumeration recheck must refuse a directory that stays swapped.
		const root = freshRoot();
		const outside = freshRoot();
		mkdirSync(join(root, "realdir"));
		writeFileSync(join(root, "realdir", "inner.txt"), "inside");
		writeFileSync(join(outside, "secret.txt"), "secret");
		symlinkSync(join(root, "realdir"), join(root, "link"), "junction");
		const swap = () => {
			rmSync(join(root, "realdir"), { recursive: true, force: true });
			symlinkSync(outside, join(root, "realdir"), "junction");
		};
		const adapter = createLocalFileAdapter(swapAfterOpenFs(swap));
		expect(await codeOf(adapter.list(pane(root), "link"))).toBe("path-outside-root");
	});

	test("a file swapped during the read loop refuses after reading (post-read recheck)", async () => {
		const root = freshRoot();
		writeFileSync(join(root, "hello.txt"), "inside");
		const adapter = createLocalFileAdapter(swapDuringReadFs(join(root, "hello.txt"), "outside"));
		expect(await codeOf(adapter.read(pane(root), "hello.txt"))).toBe("path-outside-root");
	});

	test("a stat/fstat with ino === 0 fails closed instead of trusting a zero identity", async () => {
		const root = freshRoot();
		writeFileSync(join(root, "hello.txt"), "hello");
		const adapter = createLocalFileAdapter(zeroInoFs());
		expect(await codeOf(adapter.read(pane(root), "hello.txt"))).toBe("path-outside-root");
		expect(await codeOf(adapter.list(pane(root), ""))).toBe("path-outside-root");
	});

	test("a swap-and-restore between the first stat/open and the recheck refuses (fd pins the outside inode)", async () => {
		const root = freshRoot();
		const outside = freshRoot();
		mkdirSync(join(root, "realdir"));
		writeFileSync(join(root, "realdir", "inner.txt"), "inside");
		writeFileSync(join(outside, "inner.txt"), "secret");
		symlinkSync(join(root, "realdir"), join(root, "link"), "junction");
		const swap = () => {
			rmSync(join(root, "realdir"), { recursive: true, force: true });
			symlinkSync(outside, join(root, "realdir"), "junction");
		};
		const restore = () => {
			rmSync(join(root, "realdir"), { recursive: true, force: true });
			mkdirSync(join(root, "realdir"));
			writeFileSync(join(root, "realdir", "inner.txt"), "inside");
		};
		const adapter = createLocalFileAdapter(swapAndRestoreFs(swap, restore));
		expect(await codeOf(adapter.read(pane(root), join("link", "inner.txt")))).toBe("path-outside-root");
	});

	symlinkTest("list does not call realpath/open on symlink entries", async () => {
		const root = freshRoot();
		mkdirSync(join(root, "realdir"));
		writeFileSync(join(root, "realdir", "inner.txt"), "inner");
		writeFileSync(join(root, "plain.txt"), "plain");
		symlinkSync(join(root, "realdir"), join(root, "linkdir"), "junction");
		const counts = { realpath: 0, open: 0, stat: 0 };
		const adapter = createLocalFileAdapter(countingFs(counts));
		const res = await adapter.list(pane(root), "");
		expect(res.entries.find((e) => e.name === "linkdir")?.isDirectory).toBe(false);
		expect(res.entries.find((e) => e.name === "plain.txt")?.isDirectory).toBe(false);
		// Only the target resolution (2 realpath + 1 stat) plus the
		// post-enumeration recheck (2 realpath + 1 stat) — no entry opens.
		expect(counts.open).toBe(0);
		expect(counts.realpath).toBe(4);
		expect(counts.stat).toBe(2);
	});

	test("a raw Dir.readSync EIO error is wrapped by fsError, not leaked", async () => {
		const root = freshRoot();
		writeFileSync(join(root, "hello.txt"), "hello");
		const adapter = createLocalFileAdapter(eioDirFs());
		const code = await codeOf(adapter.list(pane(root), ""));
		expect(code).toBe("files-failed");
		expect(code).not.toBe("EIO");
	});
});

describe("local file adapter — fsError normalization", () => {
	const cases: Array<[string, string, string]> = [
		["EISDIR", "EISDIR: is a directory", "is-a-directory"],
		["ENOTDIR", "ENOTDIR: not a directory", "not-a-directory"],
		["EACCES", "EACCES: permission denied", "permission-denied"],
		["EPERM", "EPERM: operation not permitted", "permission-denied"],
		["ENOENT", "ENOENT: no such file or directory", "not-found"],
	];
	for (const [raw, message, expected] of cases) {
		test(`fsError maps ${raw} to ${expected}`, () => {
			expect(fsError(Object.assign(new Error(message), { code: raw }), "fallback").code).toBe(expected);
		});
	}
	test("fsError maps uncoded directory/permission/not-found messages", () => {
		expect(fsError(new Error("head: sub: Is a directory"), "fallback").code).toBe("is-a-directory");
		expect(fsError(new Error("head: x: Not a directory"), "fallback").code).toBe("not-a-directory");
		expect(fsError(new Error("head: secret: Permission denied"), "fallback").code).toBe("permission-denied");
		expect(fsError(new Error("head: x: operation not permitted"), "fallback").code).toBe("permission-denied");
		expect(fsError(new Error("head: x: No such file or directory"), "fallback").code).toBe("not-found");
	});
});
