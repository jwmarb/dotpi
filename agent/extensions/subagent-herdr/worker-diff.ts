import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { gitEnv } from "../lib/git-env.js";
import { RUN_ID_PATTERN } from "../lib/run-identity.js";
import {
  metaPath,
  workerDiffBundlePath,
  workerDiffFinalizerLockPath,
  workerDiffManifestPath,
  workerDiffSnapshotIndexPath,
  workerDiffSnapshotObjectPath,
} from "./rundir.js";
import { readWorkerJournal } from "./worker-journal.js";
import type { WorkerDiffManifest, WorkerJournalRecord } from "./worker-artifacts.js";

const SHA256_PATTERN = /^[a-f0-9]{64}$/;

type Snapshot = Map<string, Buffer>;

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function atomicWrite(path: string, data: Buffer | string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.${randomBytes(8).toString("hex")}.tmp`);
  const fd = openSync(temporary, "wx");
  try {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
    let offset = 0;
    while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset, null);
    fsyncSync(fd);
    closeSync(fd);
    renameSync(temporary, path);
  } catch (error) {
    try { closeSync(fd); } catch { /* already closed */ }
    rmSync(temporary, { force: true });
    throw error;
  }
}

function readMeta(runDir: string, runId: string): {
  task: string;
  workspaceRoot: string;
  cwd: string;
  environment: string;
} {
  const value: unknown = JSON.parse(readFileSync(metaPath(runDir), "utf8"));
  if (typeof value !== "object" || value === null) throw new TypeError("invalid run metadata");
  const meta = value as Record<string, unknown>;
  if (meta.runId !== runId || meta.agent !== "worker") throw new TypeError("run metadata does not name this worker");
  if (typeof meta.task !== "string" || typeof meta.cwd !== "string") throw new TypeError("run metadata is missing task/cwd");
  return {
    task: meta.task,
    workspaceRoot: typeof meta.workspaceRoot === "string" ? meta.workspaceRoot : meta.cwd,
    cwd: meta.cwd,
    environment: typeof meta.environment === "string" ? meta.environment : "local",
  };
}

function readSnapshot(runDir: string, snapshotId: string): Snapshot {
  const indexPath = workerDiffSnapshotIndexPath(runDir, snapshotId);
  const value: unknown = JSON.parse(readFileSync(indexPath, "utf8"));
  if (typeof value !== "object" || value === null) throw new TypeError("invalid snapshot index");
  const index = value as { version?: unknown; files?: unknown };
  if (index.version !== 1 || !Array.isArray(index.files)) throw new TypeError("invalid snapshot index");
  const snapshot: Snapshot = new Map();
  for (const entry of index.files) {
    if (typeof entry !== "object" || entry === null) throw new TypeError("invalid snapshot entry");
    const { path, sha256: hash } = entry as { path?: unknown; sha256?: unknown };
    if (typeof path !== "string" || !isAbsolute(path) || resolve(path) !== path) throw new TypeError("snapshot path must be absolute and normalized");
    if (typeof hash !== "string" || !SHA256_PATTERN.test(hash)) throw new TypeError("invalid snapshot object hash");
    if (snapshot.has(path)) throw new TypeError("duplicate snapshot path");
    const objectPath = workerDiffSnapshotObjectPath(runDir, snapshotId, hash);
    const content = readFileSync(objectPath);
    if (sha256(content) !== hash) throw new TypeError("snapshot object hash mismatch");
    snapshot.set(path, content);
  }
  return snapshot;
}

function temporaryFile(runDir: string, label: string, content?: Buffer): string {
  const path = join(runDir, `.worker-diff-${label}-${randomBytes(8).toString("hex")}`);
  if (content) writeFileSync(path, content, { flag: "wx" });
  return path;
}

function diffFile(runDir: string, path: string, before: Buffer | undefined, after: Buffer | undefined): Buffer {
  const beforePath = before ? temporaryFile(runDir, "before", before) : "/dev/null";
  const afterPath = after ? temporaryFile(runDir, "after", after) : "/dev/null";
  const outputPath = temporaryFile(runDir, "output");
  const outputFd = openSync(outputPath, "w");
  try {
    const result = spawnSync("git", ["diff", "--no-index", "--no-color", "--", beforePath, afterPath], {
      cwd: runDir,
      env: gitEnv(),
      stdio: ["ignore", outputFd, "pipe"],
    });
    if (result.error || (result.status !== 0 && result.status !== 1)) {
      throw new Error(`git diff failed for ${path}: ${result.error?.message ?? result.status ?? "unknown"}`);
    }
  } finally {
    closeSync(outputFd);
  }
  try {
    const lines = readFileSync(outputPath, "utf8").split("\n").map((line) => {
      if (line.startsWith("diff --git ")) return `diff --git ${path} ${path}`;
      if (line.startsWith("--- ")) return before ? `--- ${path}` : "--- /dev/null";
      if (line.startsWith("+++ ")) return after ? `+++ ${path}` : "+++ /dev/null";
      return line;
    });
    return Buffer.from(lines.join("\n"), "utf8");
  } finally {
    for (const temporary of [beforePath, afterPath, outputPath]) {
      if (temporary !== "/dev/null") rmSync(temporary, { force: true });
    }
  }
}

function incompleteManifest(runDir: string, runId: string, fingerprint: string, error: unknown): WorkerDiffManifest {
  let meta: ReturnType<typeof readMeta> = { task: "", workspaceRoot: "", cwd: "", environment: "local" };
  try { meta = readMeta(runDir, runId); } catch { /* use explicit empty metadata */ }
  return {
    version: 1,
    runId,
    task: meta.task,
    workspaceRoot: meta.workspaceRoot,
    cwd: meta.cwd,
    environment: meta.environment,
    files: [],
    fileErrors: {},
    ambiguous: [],
    diagnostics: [error instanceof Error ? error.message : String(error)],
    status: "incomplete",
    journalFingerprint: fingerprint,
  };
}

function writeManifest(runDir: string, manifest: WorkerDiffManifest): void {
  atomicWrite(workerDiffManifestPath(runDir), `${JSON.stringify(manifest, null, 2)}\n`);
}

export function finalizeWorkerDiff(input: { runDir: string; runId: string; runDirBases?: readonly string[] }): void {
  const { runDir, runId } = input;
  if (!RUN_ID_PATTERN.test(runId)) throw new TypeError("invalid worker run id");
  let lockFd: number | undefined;
  try {
    const journal = readWorkerJournal(runDir);
    const manifestPath = workerDiffManifestPath(runDir);
    if (existsSync(manifestPath) && existsSync(workerDiffBundlePath(runDir))) {
      try {
        const existing = JSON.parse(readFileSync(manifestPath, "utf8")) as { journalFingerprint?: unknown };
        if (existing.journalFingerprint === journal.fingerprint) return;
      } catch { /* re-finalize a corrupt or partial manifest */ }
    }

    mkdirSync(dirname(workerDiffFinalizerLockPath(runDir)), { recursive: true });
    lockFd = openSync(workerDiffFinalizerLockPath(runDir), "wx");
    writeSync(lockFd, JSON.stringify({ token: randomBytes(16).toString("hex"), runId }), null, "utf8");
    fsyncSync(lockFd);

    const meta = readMeta(runDir, runId);
    const calls = new Map<string, WorkerJournalRecord[]>();
    for (const record of journal.records) {
      if (!record.callId || !record.kind.startsWith("tool_")) continue;
      const group = calls.get(record.callId) ?? [];
      group.push(record);
      calls.set(record.callId, group);
    }

    const chunks: Buffer[] = [];
    const files = new Set<string>();
    const fileErrors: Record<string, string[]> = {};
    const ambiguous = new Set<string>();
    const diagnostics: string[] = [];
    for (const [callId, group] of calls) {
      const beforeRecord = group.find((record) => record.kind === "tool_before");
      const afterRecord = group.find((record) => record.kind === "tool_after");
      if (!beforeRecord?.snapshotId || !afterRecord?.snapshotId) {
        diagnostics.push(`call ${callId} is missing a before/after snapshot`);
        continue;
      }
      try {
        const before = readSnapshot(runDir, beforeRecord.snapshotId);
        const after = readSnapshot(runDir, afterRecord.snapshotId);
        const paths = [...new Set([...before.keys(), ...after.keys()])].sort();
        for (const path of paths) {
          const beforeContent = before.get(path);
          const afterContent = after.get(path);
          if (beforeContent?.equals(afterContent ?? Buffer.alloc(0)) && beforeContent !== undefined && afterContent !== undefined) continue;
          if (beforeContent === undefined && afterContent === undefined) continue;
          if (files.has(path)) ambiguous.add(path);
          files.add(path);
          chunks.push(diffFile(runDir, path, beforeContent, afterContent));
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        fileErrors[callId] = [message];
        diagnostics.push(message);
      }
    }

    const bundle = Buffer.concat(chunks);
    const status = diagnostics.length > 0 || Object.keys(fileErrors).length > 0 ? "incomplete" : "complete";
    const manifest: WorkerDiffManifest = {
      version: 1,
      runId,
      task: meta.task,
      workspaceRoot: meta.workspaceRoot,
      cwd: meta.cwd,
      environment: meta.environment,
      files: [...files].sort(),
      fileErrors,
      ambiguous: [...ambiguous].sort(),
      diagnostics,
      status,
      journalFingerprint: journal.fingerprint,
      ...(status === "complete" ? { bundleSha256: sha256(bundle), bundleBytes: bundle.length } : {}),
    };
    atomicWrite(workerDiffBundlePath(runDir), bundle);
    writeManifest(runDir, manifest);
  } catch (error) {
    try {
      const journal = readWorkerJournal(runDir);
      writeManifest(runDir, incompleteManifest(runDir, runId, journal.fingerprint, error));
    } catch { /* best-effort incomplete artifact; never block completion */ }
  } finally {
    if (lockFd !== undefined) {
      try { closeSync(lockFd); } catch { /* already closed */ }
      try { rmSync(workerDiffFinalizerLockPath(runDir), { force: true }); } catch { /* best effort */ }
    }
  }
}

export function readWorkerDiffBundle(runDir: string): { manifest: WorkerDiffManifest; diff: Buffer } {
  const value: unknown = JSON.parse(readFileSync(workerDiffManifestPath(runDir), "utf8"));
  if (typeof value !== "object" || value === null) throw new TypeError("invalid worker diff manifest");
  const manifest = value as WorkerDiffManifest;
  if (manifest.version !== 1 || !RUN_ID_PATTERN.test(manifest.runId) || manifest.status !== "complete") {
    throw new TypeError("worker diff bundle is incomplete or invalid");
  }
  if (!Array.isArray(manifest.files) || typeof manifest.journalFingerprint !== "string" ||
      typeof manifest.bundleSha256 !== "string" || !SHA256_PATTERN.test(manifest.bundleSha256) ||
      typeof manifest.bundleBytes !== "number" || manifest.bundleBytes < 0) {
    throw new TypeError("worker diff manifest is missing integrity fields");
  }
  const diff = readFileSync(workerDiffBundlePath(runDir));
  if (diff.length !== manifest.bundleBytes || sha256(diff) !== manifest.bundleSha256) {
    throw new TypeError("worker diff bundle integrity check failed");
  }
  return { manifest, diff };
}
