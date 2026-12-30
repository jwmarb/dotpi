import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finalizeWorkerDiff, readWorkerDiffBundle } from "./worker-diff.js";
import { openWorkerJournal } from "./worker-journal.js";

const dirs: string[] = [];
const runId = "sub-ab12";
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const makeDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "worker-diff-"));
  dirs.push(dir);
  return dir;
};
const writeMeta = (runDir: string, cwd: string) => {
  writeFileSync(join(runDir, "meta.json"), JSON.stringify({ runId, agent: "worker", task: "task", cwd, workspaceRoot: cwd, environment: "local", status: "done" }));
};
const writeSnapshot = (runDir: string, id: string, files: Array<[string, string | Buffer]>) => {
  const dir = join(runDir, "worker-diff", "snapshots", id);
  mkdirSync(join(dir, "objects"), { recursive: true });
  const entries = files.map(([path, content]) => {
    const sha256 = hash(content);
    writeFileSync(join(dir, "objects", sha256), content);
    return { path, sha256 };
  });
  writeFileSync(join(dir, "index.json"), JSON.stringify({ version: 1, files: entries }));
};
const writeJournal = (runDir: string, before: string, after: string) => {
  const writer = openWorkerJournal({ runDir, runId, writerId: "a".repeat(32) });
  const event = { toolCallId: "call-1", toolName: "edit", input: { path: "a.txt" } };
  writer.startTool(event);
  writer.beforeTool(event, before);
  writer.afterTool(event, after);
  writer.endTool({ toolCallId: "call-1", isError: false, durationMs: 1 });
  writer.close();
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
});
