import { afterEach, describe, expect, jest, test } from "bun:test";
import { createHash } from "node:crypto";
import * as childProcess from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fs from "node:fs";
import { finalizeWorkerDiff, invalidateWorkerDiff, readWorkerDiffBundle } from "./worker-diff.js";
import { openWorkerJournal } from "./worker-journal.js";

const dirs: string[] = [];
const runId = "sub-ab12";
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const makeDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "worker-diff-"));
  dirs.push(dir);
  return dir;
};
const writeMeta = (runDir: string, cwd: string, over: Record<string, unknown> = {}) => {
  writeFileSync(join(runDir, "meta.json"), JSON.stringify({ runId, agent: "worker", task: "task", cwd, workspaceRoot: cwd, environment: "local", status: "done", ...over }));
};
const writeSnapshot = (runDir: string, id: string, files: Array<[string, string | Buffer]>, root?: string, metadata: Record<string, { mode?: number; target?: string }> = {}) => {
  const dir = join(runDir, "worker-diff", "snapshots", id);
  mkdirSync(join(dir, "objects"), { recursive: true });
  const entries = files.map(([path, content]) => {
    const sha256 = hash(content);
    writeFileSync(join(dir, "objects", sha256), content);
    return { path, sha256, ...(metadata[path] ?? {}) };
  });
  writeFileSync(join(dir, "index.json"), JSON.stringify({ version: 1, ...(root ? { root } : {}), files: entries }));
};
const writeJournalFor = (runDir: string, id: string, writerId: string, callId: string, before: string, after: string) => {
  const writer = openWorkerJournal({ runDir, runId: id, writerId });
  const event = { toolCallId: callId, toolName: "edit", input: { path: "a.txt" } };
  writer.startTool(event);
  writer.beforeTool(event, before);
  writer.afterTool(event, after);
  writer.endTool({ toolCallId: callId, isError: false, durationMs: 1 });
  writer.close();
};
const writeJournal = (runDir: string, before: string, after: string) => {
  writeJournalFor(runDir, runId, "a".repeat(32), "call-1", before, after);
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("worker diff finalizer", () => {
  test("writes a complete absolute-path diff and verifies its hash", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "a.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before", [[path, "before\n"]]);
    writeSnapshot(runDir, "after", [[path, "after\n"]]);
    writeJournal(runDir, "before", "after");
    finalizeWorkerDiff({ runDir, runId });
    const bundle = readWorkerDiffBundle(runDir);
    expect(bundle.manifest.status).toBe("complete");
    expect(bundle.manifest.files).toEqual([path]);
    expect(bundle.diff.toString("utf8")).toContain(path);
    expect(bundle.diff.toString("utf8")).toContain("-before");
    expect(bundle.diff.toString("utf8")).toContain("+after");
    expect(bundle.manifest.bundleSha256).toBe(hash(bundle.diff));
    expect(bundle.manifest.bundleBytes).toBe(bundle.diff.length);
  });

  test("preserves diffs larger than the old 20 KB limit and is idempotent", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "large.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before", [[path, `before\n${"x".repeat(30_000)}`]]);
    writeSnapshot(runDir, "after", [[path, `after\n${"y".repeat(30_000)}`]]);
    writeJournal(runDir, "before", "after");
    finalizeWorkerDiff({ runDir, runId });
    const first = readWorkerDiffBundle(runDir);
    expect(first.diff.length).toBeGreaterThan(20_000);
    const bundlePath = join(runDir, "worker-diff", "bundle.diff");
    const manifestPath = join(runDir, "worker-diff", "manifest.json");
    const beforeBundle = readFileSync(bundlePath);
    const beforeManifest = readFileSync(manifestPath, "utf8");
    finalizeWorkerDiff({ runDir, runId });
    expect(readFileSync(bundlePath)).toEqual(beforeBundle);
    expect(readFileSync(manifestPath, "utf8")).toBe(beforeManifest);
  });

  test("represents deletions and marks missing snapshots incomplete", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "gone.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before", [[path, "gone\n"]]);
    writeSnapshot(runDir, "after", []);
    writeJournal(runDir, "before", "after");
    finalizeWorkerDiff({ runDir, runId });
    const bundle = readWorkerDiffBundle(runDir);
    expect(bundle.diff.toString("utf8")).toContain("/dev/null");
    expect(bundle.diff.toString("utf8")).toContain(path);

    const missingDir = makeDir();
    writeMeta(missingDir, cwd);
    writeSnapshot(missingDir, "before", [[path, "gone\n"]]);
    writeJournal(missingDir, "before", "missing");
    finalizeWorkerDiff({ runDir: missingDir, runId });
    const manifest = JSON.parse(readFileSync(join(missingDir, "worker-diff", "manifest.json"), "utf8"));
    expect(manifest.status).toBe("incomplete");
    expect(() => readWorkerDiffBundle(missingDir)).toThrow();
  });

describe("worker diff hardening", () => {
  test("preserves body lines that begin with diff header prefixes", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "a.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before", [[path, "-- comment\n"]]);
    writeSnapshot(runDir, "after", [[path, "++ added\n"]]);
    writeJournal(runDir, "before", "after");
    finalizeWorkerDiff({ runDir, runId });
    const diff = readWorkerDiffBundle(runDir).diff.toString("utf8");
    expect(diff).toContain("--- comment");
    expect(diff).toContain("+++ added");
  });

  test("rejects non-UTF8 diff bytes as incomplete", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "a.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before", [[path, Buffer.from([0xff, 0x0a])]]);
    writeSnapshot(runDir, "after", [[path, Buffer.from([0xfe, 0x0a])]]);
    writeJournal(runDir, "before", "after");
    finalizeWorkerDiff({ runDir, runId });
    const manifest = JSON.parse(readFileSync(join(runDir, "worker-diff", "manifest.json"), "utf8"));
    expect(manifest.status).toBe("incomplete");
    expect(() => readWorkerDiffBundle(runDir)).toThrow();
  });

  test("rejects binary diff output as incomplete", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "a.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before", [[path, Buffer.from([0x00, 0x01])]]);
    writeSnapshot(runDir, "after", [[path, Buffer.from([0x00, 0x02])]]);
    writeJournal(runDir, "before", "after");
    finalizeWorkerDiff({ runDir, runId });
    const manifest = JSON.parse(readFileSync(join(runDir, "worker-diff", "manifest.json"), "utf8"));
    expect(manifest.status).toBe("incomplete");
  });

  test("treats an absent journal as incomplete", () => {
    const runDir = makeDir();
    writeMeta(runDir, join(runDir, "repo"));
    finalizeWorkerDiff({ runDir, runId });
    const manifest = JSON.parse(readFileSync(join(runDir, "worker-diff", "manifest.json"), "utf8"));
    expect(manifest.status).toBe("incomplete");
  });

  test("treats an open call as incomplete", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "a.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before", [[path, "before\n"]]);
    writeSnapshot(runDir, "after", [[path, "after\n"]]);
    const writer = openWorkerJournal({ runDir, runId, writerId: "a".repeat(32) });
    writer.startTool({ toolCallId: "open-call", toolName: "edit", input: { path } });
    writer.close();
    finalizeWorkerDiff({ runDir, runId });
    const manifest = JSON.parse(readFileSync(join(runDir, "worker-diff", "manifest.json"), "utf8"));
    expect(manifest.status).toBe("incomplete");
  });

  test("does not make blocked not_executed calls incomplete", () => {
    const runDir = makeDir();
    writeMeta(runDir, join(runDir, "repo"));
    const writer = openWorkerJournal({ runDir, runId, writerId: "a".repeat(32) });
    writer.startTool({ toolCallId: "blocked", toolName: "bash", input: { command: "blocked" } });
    writer.endTool({ toolCallId: "blocked", isError: true });
    writer.close();
    finalizeWorkerDiff({ runDir, runId });
    const manifest = JSON.parse(readFileSync(join(runDir, "worker-diff", "manifest.json"), "utf8"));
    expect(manifest.status).toBe("complete");
    expect(manifest.diagnostics.join("\n")).not.toContain("missing a before/after snapshot");
  });

  test("does not overwrite a complete manifest on lock contention", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "a.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before", [[path, "before\n"]]);
    writeSnapshot(runDir, "after", [[path, "after\n"]]);
    writeJournal(runDir, "before", "after");
    finalizeWorkerDiff({ runDir, runId });
    const manifestPath = join(runDir, "worker-diff", "manifest.json");
    const before = readFileSync(manifestPath, "utf8");
    const other = openWorkerJournal({ runDir, runId, writerId: "b".repeat(32) });
    other.startTool({ toolCallId: "other", toolName: "edit", input: { path } });
    other.endTool({ toolCallId: "other", isError: false, durationMs: 1 });
    other.close();
    writeFileSync(join(runDir, "worker-diff", "finalizer.lock"), JSON.stringify({ token: "live", runId, pid: process.pid, at: 0 }));
    finalizeWorkerDiff({ runDir, runId });
    expect(readFileSync(manifestPath, "utf8")).toBe(before);
  });

  test("reclaims a stale finalizer lock", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "a.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before", [[path, "before\n"]]);
    writeSnapshot(runDir, "after", [[path, "after\n"]]);
    writeJournal(runDir, "before", "after");
    const lockPath = join(runDir, "worker-diff", "finalizer.lock");
    writeFileSync(lockPath, JSON.stringify({ token: "stale", runId, pid: 999999, at: 0 }));
    finalizeWorkerDiff({ runDir, runId });
    expect(readWorkerDiffBundle(runDir).manifest.status).toBe("complete");
    expect(() => readFileSync(lockPath)).toThrow();
  });

  test("re-finalizes an incomplete manifest instead of returning it forever", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "a.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before", [[path, "before\n"]]);
    writeJournal(runDir, "before", "missing");
    finalizeWorkerDiff({ runDir, runId });
    expect(JSON.parse(readFileSync(join(runDir, "worker-diff", "manifest.json"), "utf8")).status).toBe("incomplete");
    writeSnapshot(runDir, "missing", [[path, "after\n"]]);
    finalizeWorkerDiff({ runDir, runId });
    expect(readWorkerDiffBundle(runDir).manifest.status).toBe("complete");
  });

  test("uses the snapshot root for a nested cwd", () => {
    const runDir = makeDir();
    const root = join(runDir, "repo");
    const cwd = join(root, "nested");
    const path = join(root, "outside.txt");
    writeMeta(runDir, cwd, { workspaceRoot: cwd });
    writeSnapshot(runDir, "before", [[path, "before\n"]], root);
    writeSnapshot(runDir, "after", [[path, "after\n"]], root);
    writeJournal(runDir, "before", "after");
    finalizeWorkerDiff({ runDir, runId });
    expect(readWorkerDiffBundle(runDir).manifest.workspaceRoot).toBe(root);
  });

  test("marks overlapping sibling worker paths ambiguous", () => {
    const runsBase = makeDir();
    const cwd = join(runsBase, "workspace");
    mkdirSync(cwd, { recursive: true });
    const path = join(cwd, "shared.txt");
    const currentDir = join(runsBase, "sub-a111");
    const siblingDir = join(runsBase, "sub-b222");
    mkdirSync(currentDir, { recursive: true });
    mkdirSync(siblingDir, { recursive: true });
    writeMeta(currentDir, cwd, { runId: "sub-a111", rootSessionId: "session-1", startedAt: 1, finishedAt: 10 });
    writeMeta(siblingDir, cwd, { runId: "sub-b222", rootSessionId: "session-1", startedAt: 5, finishedAt: 15 });
    writeSnapshot(currentDir, "before", [[path, "before\n"], [join(cwd, "current.txt"), "current-before\n"]]);
    writeSnapshot(currentDir, "after", [[path, "after\n"], [join(cwd, "current.txt"), "current-after\n"]]);
    writeSnapshot(siblingDir, "before", [[path, "sibling-before\n"], [join(cwd, "sibling.txt"), "sibling-only-before\n"]]);
    writeSnapshot(siblingDir, "after", [[path, "sibling-after\n"], [join(cwd, "sibling.txt"), "sibling-only-after\n"]]);
    writeJournalFor(currentDir, "sub-a111", "a".repeat(32), "current", "before", "after");
    writeJournalFor(siblingDir, "sub-b222", "b".repeat(32), "sibling", "before", "after");
    finalizeWorkerDiff({ runDir: currentDir, runId: "sub-a111", runDirBases: [runsBase] });
    expect(readWorkerDiffBundle(currentDir).manifest.ambiguous).toContain(path);
    expect(readWorkerDiffBundle(currentDir).manifest.ambiguous).not.toContain(join(cwd, "current.txt"));
  });

  test("does not mark sequential same-worker edits ambiguous", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "a.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before-1", [[path, "base\n"]]);
    writeSnapshot(runDir, "after-1", [[path, "one\n"]]);
    writeSnapshot(runDir, "before-2", [[path, "one\n"]]);
    writeSnapshot(runDir, "after-2", [[path, "two\n"]]);
    const writer = openWorkerJournal({ runDir, runId, writerId: "a".repeat(32) });
    for (const [callId, before, after] of [["one", "before-1", "after-1"], ["two", "before-2", "after-2"]] as const) {
      const event = { toolCallId: callId, toolName: "edit", input: { path } };
      writer.startTool(event);
      writer.beforeTool(event, before);
      writer.afterTool(event, after);
      writer.endTool({ toolCallId: callId, isError: false, durationMs: 1 });
    }
    writer.close();
    finalizeWorkerDiff({ runDir, runId });
    expect(readWorkerDiffBundle(runDir).manifest.ambiguous).not.toContain(path);
  });

  test("marks cross-boundary drift ambiguous when the next call touches the path", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "a.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before-1", [[path, "base\n"]]);
    writeSnapshot(runDir, "after-1", [[path, "one\n"]]);
    writeSnapshot(runDir, "before-2", [[path, "external\n"]]);
    writeSnapshot(runDir, "after-2", [[path, "two\n"]]);
    const writer = openWorkerJournal({ runDir, runId, writerId: "a".repeat(32) });
    for (const [callId, before, after] of [["one", "before-1", "after-1"], ["two", "before-2", "after-2"]] as const) {
      const event = { toolCallId: callId, toolName: "edit", input: { path } };
      writer.startTool(event);
      writer.beforeTool(event, before);
      writer.afterTool(event, after);
      writer.endTool({ toolCallId: callId, isError: false, durationMs: 1 });
    }
    writer.close();
    finalizeWorkerDiff({ runDir, runId });
    expect(readWorkerDiffBundle(runDir).manifest.ambiguous).toContain(path);
  });

  test("rejects a symlinked snapshot index", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "a.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before", [[path, "before\n"]]);
    writeSnapshot(runDir, "after", [[path, "after\n"]]);
    writeJournal(runDir, "before", "after");
    const indexPath = join(runDir, "worker-diff", "snapshots", "before", "index.json");
    const real = join(runDir, "real-index.json");
    writeFileSync(real, readFileSync(indexPath));
    rmSync(indexPath);
    symlinkSync(real, indexPath);
    finalizeWorkerDiff({ runDir, runId });
    expect(JSON.parse(readFileSync(join(runDir, "worker-diff", "manifest.json"), "utf8")).status).toBe("incomplete");
  });
});
});


describe("worker diff artifact races", () => {
  test("rejects a symlinked snapshot ancestor", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "a.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before", [[path, "before\n"]]);
    writeSnapshot(runDir, "after", [[path, "after\n"]]);
    writeJournal(runDir, "before", "after");
    const snapshots = join(runDir, "worker-diff", "snapshots");
    const real = join(runDir, "real-snapshots");
    fs.renameSync(snapshots, real);
    fs.symlinkSync(real, snapshots);
    finalizeWorkerDiff({ runDir, runId });
    const manifest = JSON.parse(readFileSync(join(runDir, "worker-diff", "manifest.json"), "utf8"));
    expect(manifest.status).toBe("incomplete");
  });

  test("does not unlink a replacement finalizer lock on release", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "a.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before", [[path, "before\n"]]);
    writeSnapshot(runDir, "after", [[path, "after\n"]]);
    writeJournal(runDir, "before", "after");
    const lockPath = join(runDir, "worker-diff", "finalizer.lock");
    const realRename = fs.renameSync;
    let replaced = false;
    const rename = jest.spyOn(fs, "renameSync").mockImplementation(((oldPath: unknown, newPath: unknown) => {
      if (!replaced && String(oldPath) === lockPath) {
        replaced = true;
        writeFileSync(lockPath, JSON.stringify({ token: "other", runId, pid: process.pid, at: Date.now() }));
      }
      return (realRename as (...args: unknown[]) => unknown)(oldPath, newPath);
    }) as typeof fs.renameSync);
    try {
      finalizeWorkerDiff({ runDir, runId });
      expect(replaced).toBe(true);
      expect(JSON.parse(readFileSync(lockPath, "utf8")).token).toBe("other");
      expect(readWorkerDiffBundle(runDir).manifest.status).toBe("complete");
    } finally {
      rename.mockRestore();
    }
  });
});

describe("worker diff call instances", () => {
  test("retains the same call id across writers", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "a.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before-a", [[path, "before-a\n"]]);
    writeSnapshot(runDir, "after-a", [[path, "after-a\n"]]);
    writeSnapshot(runDir, "before-b", [[path, "before-b\n"]]);
    writeSnapshot(runDir, "after-b", [[path, "after-b\n"]]);
    const event = { toolCallId: "same-call", toolName: "edit", input: { path } };
    const a = openWorkerJournal({ runDir, runId, writerId: "a".repeat(32) });
    a.startTool(event);
    a.beforeTool(event, "before-a");
    a.afterTool(event, "after-a");
    a.endTool({ toolCallId: "same-call", isError: false, durationMs: 1 });
    a.close();
    const b = openWorkerJournal({ runDir, runId, writerId: "b".repeat(32) });
    b.startTool(event);
    b.beforeTool(event, "before-b");
    b.afterTool(event, "after-b");
    b.endTool({ toolCallId: "same-call", isError: false, durationMs: 1 });
    b.close();
    finalizeWorkerDiff({ runDir, runId });
    const diff = readWorkerDiffBundle(runDir).diff.toString("utf8");
    expect(diff).toContain("+after-a");
    expect(diff).toContain("+after-b");
  });

  test("retains the same call id across turns in one writer", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "a.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before-1", [[path, "before-1\n"]]);
    writeSnapshot(runDir, "after-1", [[path, "after-1\n"]]);
    writeSnapshot(runDir, "before-2", [[path, "before-2\n"]]);
    writeSnapshot(runDir, "after-2", [[path, "after-2\n"]]);
    const writer = openWorkerJournal({ runDir, runId, writerId: "a".repeat(32) });
    const event = { toolCallId: "same-call", toolName: "edit", input: { path } };
    for (const [before, after] of [["before-1", "after-1"], ["before-2", "after-2"]] as const) {
      writer.startTool(event);
      writer.beforeTool(event, before);
      writer.afterTool(event, after);
      writer.endTool({ toolCallId: "same-call", isError: false, durationMs: 1 });
      writer.boundary("turn_boundary");
    }
    writer.close();
    finalizeWorkerDiff({ runDir, runId });
    const diff = readWorkerDiffBundle(runDir).diff.toString("utf8");
    expect(diff).toContain("+after-1");
    expect(diff).toContain("+after-2");
  });
});

describe("worker diff metadata", () => {
  test("emits a mode-only Git diff without changing file content", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "mode.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before", [[path, "same\n"]], undefined, { [path]: { mode: 0o100644 } });
    writeSnapshot(runDir, "after", [[path, "same\n"]], undefined, { [path]: { mode: 0o100755 } });
    writeJournal(runDir, "before", "after");
    finalizeWorkerDiff({ runDir, runId });
    const bundle = readWorkerDiffBundle(runDir);
    expect(bundle.manifest.status).toBe("complete");
    expect(bundle.diff.toString("utf8")).toContain("old mode 100644");
    expect(bundle.diff.toString("utf8")).toContain("new mode 100755");
  });

  test("emits symlink target changes without following either link", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "link.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before", [[path, "old-target"]], undefined, { [path]: { mode: 0o120777, target: "old-target" } });
    writeSnapshot(runDir, "after", [[path, "new-target"]], undefined, { [path]: { mode: 0o120777, target: "new-target" } });
    writeJournal(runDir, "before", "after");
    finalizeWorkerDiff({ runDir, runId });
    const bundle = readWorkerDiffBundle(runDir);
    expect(bundle.manifest.status).toBe("complete");
    const diff = bundle.diff.toString("utf8");
    expect(diff).toContain("-old-target");
    expect(diff).toContain("+new-target");
  });
});

describe("worker diff legacy provenance", () => {
  test("accepts metadata-less legacy snapshots with an explicit meta.cwd diagnostic", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "a.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before", [[path, "before\n"]]);
    writeSnapshot(runDir, "after", [[path, "after\n"]]);
    writeJournal(runDir, "before", "after");
    finalizeWorkerDiff({ runDir, runId });
    const bundle = readWorkerDiffBundle(runDir);
    expect(bundle.manifest.status).toBe("complete");
    expect(bundle.manifest.workspaceRoot).toBe(cwd);
    expect(bundle.manifest.diagnostics).toContain("legacy snapshot has no root; using meta.cwd for call-1");
  });

  test("rejects snapshot roots that disagree with a launch baseline", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const other = join(runDir, "other");
    const path = join(cwd, "a.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "baseline", [], cwd);
    writeSnapshot(runDir, "before", [[path, "before\n"]], other);
    writeSnapshot(runDir, "after", [[path, "after\n"]], other);
    writeJournal(runDir, "before", "after");
    finalizeWorkerDiff({ runDir, runId });
    const manifest = JSON.parse(readFileSync(join(runDir, "worker-diff", "manifest.json"), "utf8"));
    expect(manifest.status).toBe("incomplete");
    expect(manifest.workspaceRoot).toBe(cwd);
  });

  test("rejects snapshot paths containing control characters", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "bad\u0001.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before", [[path, "before\n"]]);
    writeSnapshot(runDir, "after", [[path, "after\n"]]);
    writeJournal(runDir, "before", "after");
    finalizeWorkerDiff({ runDir, runId });
    const manifest = JSON.parse(readFileSync(join(runDir, "worker-diff", "manifest.json"), "utf8"));
    expect(manifest.status).toBe("incomplete");
    expect(JSON.stringify(manifest.fileErrors)).toContain("control characters");
  });
});

describe("worker diff sidecar invalidation", () => {
  test("invalidates a previously complete manifest and removes the stale bundle", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "a.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before", [[path, "before\n"]]);
    writeSnapshot(runDir, "after", [[path, "after\n"]]);
    writeJournal(runDir, "before", "after");
    finalizeWorkerDiff({ runDir, runId });
    expect(readWorkerDiffBundle(runDir).manifest.status).toBe("complete");
    invalidateWorkerDiff({ runDir, runId, diagnostic: "sidecar failed" });
    const manifest = JSON.parse(readFileSync(join(runDir, "worker-diff", "manifest.json"), "utf8"));
    expect(manifest.status).toBe("incomplete");
    expect(manifest.diagnostics).toEqual(["sidecar failed"]);
    expect(() => readWorkerDiffBundle(runDir)).toThrow();
  });
});

describe("worker diff canonical symlink mode", () => {
  test("uses Git's 120000 mode during a regular-to-symlink transition", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "link.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before", [[path, "target"]], undefined, { [path]: { mode: 0o100644 } });
    writeSnapshot(runDir, "after", [[path, "target"]], undefined, { [path]: { mode: 0o120777, target: "target" } });
    writeJournal(runDir, "before", "after");
    finalizeWorkerDiff({ runDir, runId });
    const diff = readWorkerDiffBundle(runDir).diff.toString("utf8");
    expect(diff).toContain("new mode 120000");
  });
});

describe("worker diff baseline compatibility and failure handling", () => {
  test("accepts a valid rootless legacy baseline with an explicit meta.cwd fallback", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "a.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "baseline", []);
    writeSnapshot(runDir, "before", [[path, "before\n"]]);
    writeSnapshot(runDir, "after", [[path, "after\n"]]);
    writeJournal(runDir, "before", "after");
    finalizeWorkerDiff({ runDir, runId });
    const bundle = readWorkerDiffBundle(runDir);
    expect(bundle.manifest.status).toBe("complete");
    expect(bundle.manifest.workspaceRoot).toBe(cwd);
    expect(bundle.manifest.diagnostics).toContain("rootless legacy baseline; using validated meta.cwd fallback");
  });

  test("treats a present baseline with a missing index as invalid", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "a.txt");
    writeMeta(runDir, cwd);
    mkdirSync(join(runDir, "worker-diff", "snapshots", "baseline"), { recursive: true });
    writeSnapshot(runDir, "before", [[path, "before\n"]]);
    writeSnapshot(runDir, "after", [[path, "after\n"]]);
    writeJournal(runDir, "before", "after");
    finalizeWorkerDiff({ runDir, runId });
    const manifest = JSON.parse(readFileSync(join(runDir, "worker-diff", "manifest.json"), "utf8"));
    expect(manifest.status).toBe("incomplete");
    expect(manifest.diagnostics.join("\n")).toContain("baseline snapshot is unreadable");
  });

  test("treats a symlinked baseline directory as invalid", () => {
    const runDir = makeDir();
    const external = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "a.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(external, "baseline", [], cwd);
    writeSnapshot(runDir, "before", [[path, "before\n"]]);
    writeSnapshot(runDir, "after", [[path, "after\n"]]);
    symlinkSync(join(external, "worker-diff", "snapshots", "baseline"), join(runDir, "worker-diff", "snapshots", "baseline"));
    writeJournal(runDir, "before", "after");
    finalizeWorkerDiff({ runDir, runId });
    const manifest = JSON.parse(readFileSync(join(runDir, "worker-diff", "manifest.json"), "utf8"));
    expect(manifest.status).toBe("incomplete");
    expect(manifest.diagnostics.join("\n")).toContain("baseline snapshot directory is not a real directory");
  });
});

describe("worker diff lock and journal race handling", () => {
  test("ages out a corrupt finalizer lock", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "a.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before", [[path, "before\n"]]);
    writeSnapshot(runDir, "after", [[path, "after\n"]]);
    writeJournal(runDir, "before", "after");
    const lockPath = join(runDir, "worker-diff", "finalizer.lock");
    writeFileSync(lockPath, "not json");
    fs.utimesSync(lockPath, new Date(0), new Date(0));
    finalizeWorkerDiff({ runDir, runId });
    expect(readWorkerDiffBundle(runDir).manifest.status).toBe("complete");
  });

  test("does not finalize while another writer is open", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "a.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before", [[path, "before\n"]]);
    writeSnapshot(runDir, "after", [[path, "after\n"]]);
    writeJournal(runDir, "before", "after");
    const idle = openWorkerJournal({ runDir, runId, writerId: "b".repeat(32) });
    finalizeWorkerDiff({ runDir, runId });
    idle.close();
    const manifest = JSON.parse(readFileSync(join(runDir, "worker-diff", "manifest.json"), "utf8"));
    expect(manifest.status).toBe("incomplete");
    expect(manifest.diagnostics.join("\n")).toContain("active writer");
  });

  test("rejects publication when the journal changes during diff generation", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "a.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before", [[path, "before\n"]]);
    writeSnapshot(runDir, "after", [[path, "after\n"]]);
    writeJournal(runDir, "before", "after");
    const realSpawn = childProcess.spawnSync;
    let appended = false;
    const spawn = jest.spyOn(childProcess, "spawnSync").mockImplementation(((...args: unknown[]) => {
      const result = (realSpawn as (...args: unknown[]) => unknown)(...args);
      if (!appended) {
        appended = true;
        const writer = openWorkerJournal({ runDir, runId, writerId: "b".repeat(32) });
        writer.boundary("turn_boundary");
        writer.close();
      }
      return result;
    }) as typeof childProcess.spawnSync);
    try {
      finalizeWorkerDiff({ runDir, runId });
      expect(appended).toBe(true);
      const manifest = JSON.parse(readFileSync(join(runDir, "worker-diff", "manifest.json"), "utf8"));
      expect(manifest.status).toBe("incomplete");
      expect(manifest.diagnostics.join("\n")).toContain("changed during finalization");
      expect(() => readWorkerDiffBundle(runDir)).toThrow();
    } finally {
      spawn.mockRestore();
    }
  });
});

describe("worker diff invalidation failure paths", () => {
  test("removes the bundle when the journal is corrupt", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "a.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before", [[path, "before\n"]]);
    writeSnapshot(runDir, "after", [[path, "after\n"]]);
    writeJournal(runDir, "before", "after");
    finalizeWorkerDiff({ runDir, runId });
    const segment = join(runDir, "worker-diff", "journal", `${"a".repeat(32)}.jsonl`);
    writeFileSync(segment, Buffer.from([0xff, 0x0a]));
    invalidateWorkerDiff({ runDir, runId, diagnostic: "sidecar failed" });
    expect(() => readWorkerDiffBundle(runDir)).toThrow();
  });

  test("removes the bundle when meta is missing", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "a.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before", [[path, "before\n"]]);
    writeSnapshot(runDir, "after", [[path, "after\n"]]);
    writeJournal(runDir, "before", "after");
    finalizeWorkerDiff({ runDir, runId });
    rmSync(join(runDir, "meta.json"));
    invalidateWorkerDiff({ runDir, runId, diagnostic: "sidecar failed" });
    expect(() => readWorkerDiffBundle(runDir)).toThrow();
  });

  test("removes the bundle without deleting a live replacement lock", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "a.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before", [[path, "before\n"]]);
    writeSnapshot(runDir, "after", [[path, "after\n"]]);
    writeJournal(runDir, "before", "after");
    finalizeWorkerDiff({ runDir, runId });
    const lockPath = join(runDir, "worker-diff", "finalizer.lock");
    writeFileSync(lockPath, JSON.stringify({ token: "other", pid: process.pid, at: Date.now() }));
    invalidateWorkerDiff({ runDir, runId, diagnostic: "sidecar failed" });
    expect(JSON.parse(readFileSync(lockPath, "utf8")).token).toBe("other");
    expect(() => readWorkerDiffBundle(runDir)).toThrow();
  });
});

describe("worker diff streaming and path rendering", () => {
  test("renders a non-ASCII path without Git quoting", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "café.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before", [[path, "before\n"]]);
    writeSnapshot(runDir, "after", [[path, "after\n"]]);
    writeJournal(runDir, "before", "after");
    finalizeWorkerDiff({ runDir, runId });
    const diff = readWorkerDiffBundle(runDir).diff.toString("utf8");
    expect(diff).toContain(`diff --git ${path} ${path}`);
    expect(diff).not.toContain("\\303\\251");
  });

  test("streams a diff larger than 64 MiB without truncating it", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "large.txt");
    const large = "x".repeat(64 * 1024 * 1024 + 1024);
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before", [[path, `before\n${large}`]]);
    writeSnapshot(runDir, "after", [[path, `after\n${large}`]]);
    writeJournal(runDir, "before", "after");
    finalizeWorkerDiff({ runDir, runId });
    const bundle = readWorkerDiffBundle(runDir);
    expect(bundle.manifest.status).toBe("complete");
    expect(bundle.diff.length).toBeGreaterThan(64 * 1024 * 1024);
    expect(bundle.diff.toString("utf8")).toContain("+after");
  });
});

describe("worker diff final re-grade regressions", () => {
  test("does not remove an external bundle through a symlinked worker-diff parent", () => {
    const runDir = makeDir();
    const external = makeDir();
    mkdirSync(join(external, "worker-diff"), { recursive: true });
    const externalBundle = join(external, "worker-diff", "bundle.diff");
    writeFileSync(externalBundle, "safe");
    symlinkSync(join(external, "worker-diff"), join(runDir, "worker-diff"));
    invalidateWorkerDiff({ runDir, runId, diagnostic: "sidecar failed" });
    expect(readFileSync(externalBundle, "utf8")).toBe("safe");
  });

  test("regenerates a hash-valid but non-UTF8 completed bundle", () => {
    const runDir = makeDir();
    const cwd = join(runDir, "repo");
    const path = join(cwd, "a.txt");
    writeMeta(runDir, cwd);
    writeSnapshot(runDir, "before", [[path, "before\n"]]);
    writeSnapshot(runDir, "after", [[path, "after\n"]]);
    writeJournal(runDir, "before", "after");
    finalizeWorkerDiff({ runDir, runId });
    const manifestPath = join(runDir, "worker-diff", "manifest.json");
    const bundlePath = join(runDir, "worker-diff", "bundle.diff");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const invalid = Buffer.from([0xff, 0x0a]);
    writeFileSync(bundlePath, invalid);
    manifest.bundleSha256 = hash(invalid);
    manifest.bundleBytes = invalid.length;
    writeFileSync(manifestPath, JSON.stringify(manifest));
    finalizeWorkerDiff({ runDir, runId });
    const regenerated = readWorkerDiffBundle(runDir);
    expect(regenerated.manifest.status).toBe("complete");
    expect(() => new TextDecoder("utf-8", { fatal: true }).decode(regenerated.diff)).not.toThrow();
  });
});
