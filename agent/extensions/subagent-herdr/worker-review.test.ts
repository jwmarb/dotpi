import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { finalizeWorkerDiff } from "./worker-diff.js";
import { openWorkerJournal } from "./worker-journal.js";
import {
  MAX_INLINE_REVIEWER_TASK_BYTES,
  REVIEWER_SYSTEM_PROMPT_POINTER,
  authorizeWorkerRunIds,
  planReviewerDelivery,
  renderReviewerTask,
} from "./worker-review.js";
import {
  workerDiffBundlePath,
  workerDiffManifestPath,
  workerDiffSnapshotIndexPath,
  workerDiffSnapshotObjectPath,
} from "./rundir.js";
import type { AuthorizedWorkerBundle, WorkerDiffManifest } from "./worker-artifacts.js";

const ROOT_SESSION = "session-1234";
const dirs: string[] = [];
const hash = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const writerId = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 32);

const makeWorld = () => {
  const root = mkdtempSync(join(tmpdir(), "worker-review-"));
  dirs.push(root);
  const runsBase = join(root, "runs");
  const workspace = join(root, "workspace");
  mkdirSync(runsBase, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  return { root, runsBase, workspace };
};

const writeSnapshot = (runDir: string, id: string, files: Array<[string, string | Buffer]>) => {
  const dir = join(runDir, "worker-diff", "snapshots", id);
  mkdirSync(join(dir, "objects"), { recursive: true });
  const entries = files.map(([path, content]) => {
    const sha256 = hash(content);
    writeFileSync(join(dir, "objects", sha256), content);
    return { path, sha256 };
  });
  writeFileSync(join(dir, "snapshot-index-placeholder"), "");
  writeFileSync(workerDiffSnapshotIndexPath(runDir, id), JSON.stringify({ version: 1, files: entries }));
};

const writeBundle = (
  runDir: string,
  runId: string,
  path: string,
  before: string | Buffer,
  after: string | Buffer,
) => {
  writeSnapshot(runDir, "before", [[path, before]]);
  writeSnapshot(runDir, "after", [[path, after]]);
  const writer = openWorkerJournal({ runDir, runId, writerId: writerId(runId) });
  const event = { toolCallId: "call-1", toolName: "edit", input: { path } };
  writer.startTool(event);
  writer.beforeTool(event, "before");
  writer.afterTool(event, "after");
  writer.endTool({ toolCallId: "call-1", isError: false, durationMs: 1 });
  writer.close();
  finalizeWorkerDiff({ runDir, runId });
  return JSON.parse(readFileSync(workerDiffManifestPath(runDir), "utf8")) as WorkerDiffManifest;
};

const makeWorker = (
  world: ReturnType<typeof makeWorld>,
  id: string,
  over: {
    agent?: string;
    status?: string;
    rootSessionId?: string;
    parentRunId?: string;
    task?: string;
    cwd?: string;
    environment?: string;
    withBundle?: boolean;
    path?: string;
    before?: string;
    after?: string;
  } = {},
) => {
  const runDir = join(world.runsBase, id);
  mkdirSync(runDir, { recursive: true });
  const cwd = over.cwd ?? world.workspace;
  const task = over.task ?? `task ${id}`;
  const meta: Record<string, unknown> = {
    runId: id,
    agent: over.agent ?? "worker",
    task,
    cwd,
    environment: over.environment ?? "local",
    status: over.status ?? "done",
    startedAt: 1,
    finishedAt: 2,
  };
  if (over.rootSessionId !== undefined) meta.rootSessionId = over.rootSessionId;
  if (over.parentRunId !== undefined) meta.parentRunId = over.parentRunId;
  writeFileSync(join(runDir, "meta.json"), JSON.stringify(meta, null, 2));
  let manifest: WorkerDiffManifest | undefined;
  if (over.withBundle !== false) {
    manifest = writeBundle(
      runDir,
      id,
      over.path ?? join(world.workspace, `${id}.txt`),
      over.before ?? "before\n",
      over.after ?? "after\n",
    );
  }
  return { runDir, meta, manifest };
};

const authorize = (
  world: ReturnType<typeof makeWorld>,
  ids: readonly string[] | undefined,
  over: Partial<{
    agent: string;
    callerRootSessionId: string;
    callerRunId?: string;
    runDirBases: readonly string[];
  }> = {},
) =>
  authorizeWorkerRunIds({
    agent: over.agent ?? "reviewer",
    ...(ids === undefined ? {} : { workerRunIds: ids }),
    callerRootSessionId: over.callerRootSessionId ?? ROOT_SESSION,
    ...(over.callerRunId === undefined ? {} : { callerRunId: over.callerRunId }),
    runDirBases: over.runDirBases ?? [world.runsBase],
  });

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("worker diff authorization", () => {
  test("worker diff: omission alone selects the legacy mode", () => {
    const world = makeWorld();
    expect(authorize(world, undefined)).toEqual({ ok: true, mode: "legacy" });
    expect(authorize(world, undefined, { agent: "worker" })).toEqual({ ok: true, mode: "legacy" });
  });

  test("worker diff: authorizes complete bundles in requested order", () => {
    const world = makeWorld();
    const a = makeWorker(world, "sub-aa11", { rootSessionId: ROOT_SESSION });
    const b = makeWorker(world, "sub-bb22", { rootSessionId: ROOT_SESSION, after: "after b\n" });
    const result = authorize(world, ["sub-bb22", "sub-aa11"]);
    expect(result.ok).toBe(true);
    if (!result.ok || result.mode !== "bundles") throw new Error("expected bundles");
    expect(result.bundles.map((bundle) => bundle.runId)).toEqual(["sub-bb22", "sub-aa11"]);
    expect(result.bundles[0]!.diff.toString("utf8")).toContain("after b");
    expect(result.bundles[1]!.manifest.runId).toBe("sub-aa11");
    expect(a.manifest?.status).toBe("complete");
  });

  test("worker diff: rejects non-reviewer callers, empty, duplicate and invalid ids, and missing caller identity", () => {
    const world = makeWorld();
    makeWorker(world, "sub-aa11", { rootSessionId: ROOT_SESSION });
    expect(authorize(world, ["sub-aa11"], { agent: "worker" })).toMatchObject({ ok: false });
    expect(authorize(world, [])).toMatchObject({ ok: false });
    expect(authorize(world, ["sub-aa11", "sub-aa11"])).toMatchObject({ ok: false });
    expect(authorize(world, ["../bad"])).toMatchObject({ ok: false });
    expect(authorize(world, ["sub-aa11"], { callerRootSessionId: "" })).toMatchObject({ ok: false });
  });

  test("worker diff: rejects records outside the caller root or without validated ancestry", () => {
    const world = makeWorld();
    makeWorker(world, "sub-aa11", { rootSessionId: "other-session" });
    expect(authorize(world, ["sub-aa11"])).toMatchObject({ ok: false });

    makeWorker(world, "sub-a010", { rootSessionId: ROOT_SESSION, withBundle: false });
    makeWorker(world, "sub-a020", { parentRunId: "sub-a010" });
    expect(authorize(world, ["sub-a020"], { callerRunId: "sub-a010" }).ok).toBe(true);
    expect(authorize(world, ["sub-a020"], { callerRunId: "sub-a030" })).toMatchObject({ ok: false });
    expect(authorize(world, ["sub-a020"])).toMatchObject({ ok: false });
  });

  test("worker diff: rejects non-worker records and unfinished workers", () => {
    const world = makeWorld();
    makeWorker(world, "sub-a111", { rootSessionId: ROOT_SESSION, agent: "reviewer" });
    makeWorker(world, "sub-b111", { rootSessionId: ROOT_SESSION, status: "running" });
    expect(authorize(world, ["sub-a111"])).toMatchObject({ ok: false });
    expect(authorize(world, ["sub-b111"])).toMatchObject({ ok: false });
  });

  test("worker diff: rejects invalid UTF-8 and binary bundles during authorization", () => {
    const world = makeWorld();
    for (const [id, content] of [["sub-e333", Buffer.from([0xff])], ["sub-e444", Buffer.from([0x00, 0x01])]] as const) {
      const worker = makeWorker(world, id, { rootSessionId: ROOT_SESSION });
      writeFileSync(workerDiffBundlePath(worker.runDir), content);
      const manifestPath = workerDiffManifestPath(worker.runDir);
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.bundleSha256 = hash(content);
      manifest.bundleBytes = content.length;
      writeFileSync(manifestPath, JSON.stringify(manifest));
      expect(authorize(world, [id])).toMatchObject({ ok: false });
    }
  });

  test("worker diff: rejects missing artifacts, incomplete status, and per-file errors", () => {
    const world = makeWorld();
    makeWorker(world, "sub-c111", { rootSessionId: ROOT_SESSION });
    rmSync(workerDiffBundlePath(join(world.runsBase, "sub-c111")));
    expect(authorize(world, ["sub-c111"])).toMatchObject({ ok: false });

    const incomplete = makeWorker(world, "sub-c222", { rootSessionId: ROOT_SESSION });
    const manifest = JSON.parse(readFileSync(workerDiffManifestPath(incomplete.runDir), "utf8"));
    manifest.status = "incomplete";
    writeFileSync(workerDiffManifestPath(incomplete.runDir), JSON.stringify(manifest));
    expect(authorize(world, ["sub-c222"])).toMatchObject({ ok: false });

    const errors = makeWorker(world, "sub-c333", { rootSessionId: ROOT_SESSION });
    const withErrors = JSON.parse(readFileSync(workerDiffManifestPath(errors.runDir), "utf8"));
    withErrors.fileErrors = { "call-1": ["capture failed"] };
    writeFileSync(workerDiffManifestPath(errors.runDir), JSON.stringify(withErrors));
    expect(authorize(world, ["sub-c333"])).toMatchObject({ ok: false });
  });

  test("worker diff: rejects hash/byte mismatches and journal fingerprint drift", () => {
    const world = makeWorld();
    makeWorker(world, "sub-d111", { rootSessionId: ROOT_SESSION });
    const bundlePath = workerDiffBundlePath(join(world.runsBase, "sub-d111"));
    writeFileSync(bundlePath, Buffer.concat([readFileSync(bundlePath), Buffer.from("tampered\n")]));
    expect(authorize(world, ["sub-d111"])).toMatchObject({ ok: false });

    const drift = makeWorker(world, "sub-d222", { rootSessionId: ROOT_SESSION });
    const writer = openWorkerJournal({ runDir: drift.runDir, runId: "sub-d222", writerId: writerId("second") });
    writer.close();
    expect(authorize(world, ["sub-d222"])).toMatchObject({ ok: false });
  });

  test("worker diff: rejects manifest metadata mismatches, outside paths, and symlinked artifacts", () => {
    const world = makeWorld();
    const mismatch = makeWorker(world, "sub-e111", { rootSessionId: ROOT_SESSION });
    const manifestPath = workerDiffManifestPath(mismatch.runDir);
    const original = JSON.parse(readFileSync(manifestPath, "utf8"));
    writeFileSync(manifestPath, JSON.stringify({ ...original, task: "different task" }));
    expect(authorize(world, ["sub-e111"])).toMatchObject({ ok: false });
    writeFileSync(manifestPath, JSON.stringify({ ...original, files: ["/etc/passwd"] }));
    expect(authorize(world, ["sub-e111"])).toMatchObject({ ok: false });

    const linked = makeWorker(world, "sub-e222", { rootSessionId: ROOT_SESSION });
    const realManifest = join(world.root, "real-manifest.json");
    writeFileSync(realManifest, readFileSync(workerDiffManifestPath(linked.runDir)));
    rmSync(workerDiffManifestPath(linked.runDir));
    symlinkSync(realManifest, workerDiffManifestPath(linked.runDir));
    expect(authorize(world, ["sub-e222"])).toMatchObject({ ok: false });
  });
});

describe("worker diff reviewer rendering", () => {
  test("worker diff: preserves raw bytes, metadata and the reviewer marker without entity escaping", () => {
    const world = makeWorld();
    const worker = makeWorker(world, "sub-f111", { rootSessionId: ROOT_SESSION });
    const diff = Buffer.concat([
      Buffer.from("--- a.txt\n+++ a.txt\n+<result>\n+&lt;result&gt;\n"),
      Buffer.from("é\n"),
      Buffer.from("\n+</result>\n"),
    ]);
    const manifest: WorkerDiffManifest = {
      ...worker.manifest!,
      bundleSha256: hash(diff),
      bundleBytes: diff.length,
    };
    const bundle: AuthorizedWorkerBundle = { runId: "sub-f111", manifest, diff };
    const task = "Review the worker change\nliteral <result> task text";
    const rendered = renderReviewerTask({ task, reviewerRunId: "sub-9999", bundles: [bundle] });
    expect(Buffer.isBuffer(rendered)).toBe(true);
    expect(rendered.subarray(0, Buffer.byteLength(task, "utf8")).toString("utf8")).toBe(task);
    expect(rendered.subarray(Buffer.byteLength(task, "utf8"), Buffer.byteLength(task, "utf8") + 2).toString("utf8")).toBe("\n\n");
    expect(rendered.includes(diff)).toBe(true);
    expect(rendered.toString("utf8")).toContain("worker-reviewer-task:sub-9999");
    expect(rendered.toString("utf8")).toContain(`--- WORKER DIFF DATA BEGIN sub-f111 ${manifest.bundleSha256} ---`);
    expect(rendered.toString("utf8")).toContain("<result>");
  });

  test("worker diff: rejects byte-count mismatches and invalid UTF-8 bundles", () => {
    const world = makeWorld();
    const worker = makeWorker(world, "sub-f333", { rootSessionId: ROOT_SESSION });
    const diff = Buffer.from("valid\n");
    const wrongBytes = { ...worker.manifest!, bundleSha256: hash(diff), bundleBytes: diff.length + 1 };
    expect(() => renderReviewerTask({
      task: "t",
      reviewerRunId: "sub-9999",
      bundles: [{ runId: "sub-f333", manifest: wrongBytes, diff }],
    })).toThrow();
    const invalid = Buffer.from([0xff]);
    const invalidManifest = { ...worker.manifest!, bundleSha256: hash(invalid), bundleBytes: invalid.length };
    expect(() => renderReviewerTask({
      task: "t",
      reviewerRunId: "sub-9999",
      bundles: [{ runId: "sub-f333", manifest: invalidManifest, diff: invalid }],
    })).toThrow();
  });

  test("worker diff: rejects an invalid reviewer run id", () => {
    const world = makeWorld();
    const worker = makeWorker(world, "sub-f222", { rootSessionId: ROOT_SESSION });
    expect(() =>
      renderReviewerTask({
        task: "t",
        reviewerRunId: "../bad",
        bundles: [{ runId: "sub-f222", manifest: worker.manifest!, diff: Buffer.from("x") }],
      }),
    ).toThrow();
  });
});


describe("workerRunIds reviewer delivery", () => {
  test("workerRunIds: planReviewerDelivery inlines at or below 120000 bytes and counts UTF-8 bytes", () => {
    expect(planReviewerDelivery({ renderedTask: Buffer.alloc(MAX_INLINE_REVIEWER_TASK_BYTES) })).toMatchObject({ mode: "inline" });
    const multibyte = Buffer.from("é".repeat(60_000), "utf8");
    expect(multibyte.byteLength).toBe(120_000);
    expect(planReviewerDelivery({ renderedTask: multibyte })).toMatchObject({ mode: "inline", task: "é".repeat(60_000) });
    expect(planReviewerDelivery({ renderedTask: Buffer.from("é".repeat(60_001), "utf8") })).toMatchObject({ mode: "system-prompt" });
  });

  test("workerRunIds: planReviewerDelivery preserves the original Buffer above the limit", () => {
    const padded = Buffer.concat([Buffer.from("task\n\n"), Buffer.from("é"), Buffer.from("\n"), Buffer.alloc(120_000, 0x61)]);
    const plan = planReviewerDelivery({ renderedTask: padded });
    expect(plan).toMatchObject({ mode: "system-prompt", task: REVIEWER_SYSTEM_PROMPT_POINTER });
    if (plan.mode !== "system-prompt") throw new Error("expected system-prompt mode");
    expect(plan.systemPromptAppend).toBe(padded);
  });

  test("workerRunIds: planReviewerDelivery rejects invalid UTF-8 instead of replacing it", () => {
    expect(() => planReviewerDelivery({ renderedTask: Buffer.from([0xff]) })).toThrow();
  });
});

describe("worker diff baseline binding", () => {
  test("rejects a complete bundle whose workspaceRoot disagrees with the launch baseline", () => {
    const world = makeWorld();
    const worker = makeWorker(world, "sub-aa11", { rootSessionId: ROOT_SESSION });
    mkdirSync(join(worker.runDir, "worker-diff", "snapshots", "baseline"), { recursive: true });
    writeFileSync(
      workerDiffSnapshotIndexPath(worker.runDir, "baseline"),
      JSON.stringify({ version: 1, root: join(world.root, "other"), files: [] }),
    );
    const result = authorize(world, ["sub-aa11"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("launch baseline");
  });
});

describe("worker diff legacy root validation", () => {
  test("rejects a self-declared root that is broader than the legacy cwd", () => {
    const world = makeWorld();
    const worker = makeWorker(world, "sub-e333", { rootSessionId: ROOT_SESSION });
    const manifestPath = workerDiffManifestPath(worker.runDir);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, workspaceRoot: "/", files: ["/etc/passwd"] }));
    const result = authorize(world, ["sub-e333"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("legacy cwd");
  });
});

describe("worker diff rootless legacy baseline", () => {
  test("accepts a validated rootless legacy baseline at the recorded cwd", () => {
    const world = makeWorld();
    const worker = makeWorker(world, "sub-aa12", { rootSessionId: ROOT_SESSION });
    mkdirSync(join(worker.runDir, "worker-diff", "snapshots", "baseline"), { recursive: true });
    writeFileSync(workerDiffSnapshotIndexPath(worker.runDir, "baseline"), JSON.stringify({ version: 1, files: [] }));
    const result = authorize(world, ["sub-aa12"]);
    expect(result.ok).toBe(true);
  });
});

describe("worker diff binary header detection", () => {
  test("keeps binary-marker text in hunk data and rejects a real binary header", () => {
    const world = makeWorld();
    const worker = makeWorker(world, "sub-f444", { rootSessionId: ROOT_SESSION });
    const markerDiff = Buffer.from("diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+Binary files are data\n+GIT binary patch is data\n");
    const manifest: WorkerDiffManifest = {
      ...worker.manifest!,
      bundleSha256: hash(markerDiff),
      bundleBytes: markerDiff.length,
    };
    const rendered = renderReviewerTask({
      task: "review",
      reviewerRunId: "sub-9999",
      bundles: [{ runId: worker.meta.runId as string, manifest, diff: markerDiff }],
    });
    expect(rendered.includes(markerDiff)).toBe(true);
    const binaryDiff = Buffer.from("diff --git a/a.txt b/a.txt\nBinary files a/a.txt and b/a.txt differ\n");
    const binaryManifest: WorkerDiffManifest = {
      ...worker.manifest!,
      bundleSha256: hash(binaryDiff),
      bundleBytes: binaryDiff.length,
    };
    expect(() => renderReviewerTask({
      task: "review",
      reviewerRunId: "sub-9999",
      bundles: [{ runId: worker.meta.runId as string, manifest: binaryManifest, diff: binaryDiff }],
    })).toThrow(/binary/i);
  });
});

describe("worker diff final re-grade baseline diagnostics", () => {
  test("rejects a baseline carrying capture diagnostics", () => {
    const world = makeWorld();
    const worker = makeWorker(world, "sub-aa13", { rootSessionId: ROOT_SESSION });
    mkdirSync(join(worker.runDir, "worker-diff", "snapshots", "baseline"), { recursive: true });
    writeFileSync(
      workerDiffSnapshotIndexPath(worker.runDir, "baseline"),
      JSON.stringify({ version: 1, root: world.workspace, files: [], diagnostics: ["capture failed"] }),
    );
    const result = authorize(world, ["sub-aa13"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("baseline is invalid");
  });
});
