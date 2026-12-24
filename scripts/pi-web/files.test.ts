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
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { MAX_SINGLE_FRAME_BYTES } from "../../agent/extensions/lib/remote-protocol.js";
import type { WorkspacePane } from "./workspace.js";
import { createLocalFileAdapter } from "./files.js";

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

	test("a non-Pi pane refuses with not-pi-pane before any read", async () => {
		const root = freshRoot();
		writeFileSync(join(root, "hello.txt"), "hello");
		const adapter = createLocalFileAdapter();
		expect(await codeOf(adapter.read(pane(root, "terminal"), "hello.txt"))).toBe("not-pi-pane");
		expect(await codeOf(adapter.list(pane(root, "terminal"), ""))).toBe("not-pi-pane");
	});
});
