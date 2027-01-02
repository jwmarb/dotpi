import { spawnSync } from "node:child_process";
import { TextDecoder } from "node:util";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { gitEnv } from "../lib/git-env.js";
import { COMPATIBLE_RUN_ID_PATTERN } from "../lib/run-identity.js";
import {
  assertRealDirectoryChain,
  assertRealFile,
  isWorkerRunControlPath,
  ensureRealDirectoryChain,
  listRunCandidates,
  removeRealFile,
  readRealFile,
  writeRealFileAtomic,
  writeRealFileExclusive,
  workerDiffBundlePath,
  workerDiffFinalizerLockPath,
  workerDiffManifestPath,
  workerDiffSnapshotDir,
  workerDiffSnapshotIndexPath,
  workerDiffSnapshotObjectPath,
} from "./rundir.js";
import { groupWorkerJournalCalls, readWorkerJournalForRun } from "./worker-journal.js";
import type { WorkerJournalRecord, WorkerDiffManifest } from "./worker-artifacts.js";

type Meta = {
  runId: string;
  agent: string;
  task: string;
  cwd: string;
  workspaceRoot: string;
  environment: string;
  status: string;
  rootSessionId?: string;
  startedAt?: number;
  finishedAt?: number;
};

type Snapshot = {
  root?: string;
  files: Map<string, Buffer>;
  modes: Map<string, number>;
  targets: Map<string, string>;
  diagnostics: string[];
  nonGit?: boolean;
  captureError?: string;
};
type SnapshotFileState = { content?: Buffer; mode?: number; target?: string };
type JournalSnapshot = ReturnType<typeof readWorkerJournalForRun>;
type Candidate = ReturnType<typeof listRunCandidates>[number];
type CallGroup = {
  callId: string;
  start?: WorkerJournalRecord;
  before?: WorkerJournalRecord;
  after?: WorkerJournalRecord;
  end?: WorkerJournalRecord;
};
type Lock = { token: string; path: string; base: string };

const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

function assertValidUtf8(data: Buffer): void {
  try {
    UTF8_DECODER.decode(data);
  } catch {
    throw new Error("worker diff is not valid UTF-8");
  }
}

function isAbsoluteNormalized(path: string): boolean {
  return isAbsolute(path) && resolve(path) === path;
}

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function hash(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function equalBytes(a: Buffer | undefined, b: Buffer | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.equals(b);
}

function assertReal(path: string, directory: boolean): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())) {
    throw new Error(`worker diff artifact is not a regular ${directory ? "directory" : "file"}: ${path}`);
  }
}

function atomicWrite(runDir: string, path: string, data: Buffer | string): void {
  writeRealFileAtomic(runDir, path, data);
}

function readMeta(runDir: string, runId: string): Meta {
  const path = join(runDir, "meta.json");
  assertRealDirectoryChain(dirname(path), runDir);
  assertRealFile(path, runDir);
  const value = JSON.parse(readRealFile(path, runDir).toString("utf8")) as Partial<Meta>;
  if (
    value.runId !== runId ||
    value.agent !== "worker" ||
    typeof value.task !== "string" ||
    typeof value.cwd !== "string" ||
    !isAbsoluteNormalized(value.cwd)
  ) {
    throw new TypeError("invalid worker meta.json");
  }
  return {
    runId: value.runId,
    agent: value.agent,
    task: value.task,
    cwd: value.cwd,
    workspaceRoot: typeof value.workspaceRoot === "string" && isAbsoluteNormalized(value.workspaceRoot)
      ? value.workspaceRoot
      : value.cwd,
    environment: typeof value.environment === "string" ? value.environment : "local",
    status: typeof value.status === "string" ? value.status : "done",
    rootSessionId: typeof value.rootSessionId === "string" ? value.rootSessionId : undefined,
    startedAt: typeof value.startedAt === "number" ? value.startedAt : undefined,
    finishedAt: typeof value.finishedAt === "number" ? value.finishedAt : undefined,
  };
}

function readSnapshot(runDir: string, snapshotId: string): Snapshot {
  const snapshotDir = workerDiffSnapshotDir(runDir, snapshotId);
  const indexPath = workerDiffSnapshotIndexPath(runDir, snapshotId);
  const objectsDir = join(snapshotDir, "objects");
  assertReal(snapshotDir, true);
  assertReal(indexPath, false);
  assertRealDirectoryChain(dirname(indexPath), runDir);
  const value = JSON.parse(readRealFile(indexPath, runDir).toString("utf8")) as {
    version?: unknown;
    root?: unknown;
    files?: unknown;
    diagnostics?: unknown;
    nonGit?: unknown;
    captureError?: unknown;
  };
  if (value.version !== 1 || !Array.isArray(value.files)) throw new TypeError("invalid worker diff snapshot index");
  if (value.files.length > 0) assertReal(objectsDir, true);
  if (value.root !== undefined && (typeof value.root !== "string" || !isAbsoluteNormalized(value.root))) {
    throw new TypeError("invalid worker diff snapshot root");
  }
  if (value.diagnostics !== undefined && (!Array.isArray(value.diagnostics) || value.diagnostics.some((line) => typeof line !== "string"))) {
    throw new TypeError("invalid worker diff snapshot diagnostics");
  }
  if (value.nonGit !== undefined && typeof value.nonGit !== "boolean") throw new TypeError("invalid worker diff snapshot nonGit flag");
  if (value.captureError !== undefined && typeof value.captureError !== "string") throw new TypeError("invalid worker diff snapshot capture error");
  const files = new Map<string, Buffer>();
  const modes = new Map<string, number>();
  const targets = new Map<string, string>();
  for (const entry of value.files as Array<{ path?: unknown; sha256?: unknown; mode?: unknown; target?: unknown }>) {
    if (typeof entry?.path === "string" && CONTROL_PATTERN.test(entry.path)) {
      throw new TypeError(`worker diff snapshot path contains control characters: ${JSON.stringify(entry.path)}`);
    }
    if (typeof entry.target === "string" && CONTROL_PATTERN.test(entry.target)) {
      throw new TypeError(`worker diff snapshot target contains control characters: ${JSON.stringify(entry.target)}`);
    }
    if (
      typeof entry?.path !== "string" ||
      CONTROL_PATTERN.test(entry.path) ||
      !isAbsoluteNormalized(entry.path) ||
      typeof entry.sha256 !== "string" ||
      !SHA256_PATTERN.test(entry.sha256) ||
      files.has(entry.path) ||
      (entry.mode !== undefined && (typeof entry.mode !== "number" || !Number.isInteger(entry.mode) || entry.mode < 0)) ||
      (entry.target !== undefined && (typeof entry.target !== "string" || CONTROL_PATTERN.test(entry.target)))
    ) {
      throw new TypeError("invalid worker diff snapshot file entry");
    }
    const objectPath = workerDiffSnapshotObjectPath(runDir, snapshotId, entry.sha256);
    assertReal(objectPath, false);
    assertRealDirectoryChain(dirname(objectPath), runDir);
    const content = readRealFile(objectPath, runDir);
    if (hash(content) !== entry.sha256) throw new TypeError("worker diff snapshot object hash mismatch");
    files.set(entry.path, content);
    if (entry.mode !== undefined) modes.set(entry.path, entry.mode);
    if (entry.target !== undefined) targets.set(entry.path, entry.target);
  }
  return {
    root: value.root as string | undefined,
    files,
    modes,
    targets,
    diagnostics: (value.diagnostics as string[] | undefined) ?? [],
    nonGit: value.nonGit as boolean | undefined,
    captureError: value.captureError as string | undefined,
  };
}

export type WorkerBaselineState = {
  present: boolean;
  root?: string;
  nonGit?: boolean;
  diagnostics: string[];
  error?: string;
};

export function readWorkerBaselineState(runDir: string): WorkerBaselineState {
  try {
    assertRealDirectoryChain(runDir, dirname(runDir));
  } catch (error) {
    return { present: true, diagnostics: [], error: error instanceof Error ? error.message : String(error) };
  }
  const snapshotDir = workerDiffSnapshotDir(runDir, "baseline");
  try {
    const stat = lstatSync(snapshotDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return { present: true, diagnostics: [], error: `baseline snapshot directory is not a real directory: ${snapshotDir}` };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { present: false, diagnostics: [] };
    return { present: true, diagnostics: [], error: error instanceof Error ? error.message : String(error) };
  }
  try {
    const snapshot = readSnapshot(runDir, "baseline");
    return {
      present: true,
      root: snapshot.root,
      nonGit: snapshot.nonGit,
      diagnostics: snapshot.diagnostics,
      ...(snapshot.captureError ? { error: snapshot.captureError } : {}),
    };
  } catch (error) {
    return { present: true, diagnostics: [], error: error instanceof Error ? error.message : String(error) };
  }
}

function startsWithBytes(line: Buffer, prefix: string): boolean {
  const bytes = Buffer.from(prefix, "utf8");
  return line.length >= bytes.length && line.subarray(0, bytes.length).equals(bytes);
}

function splitLines(data: Buffer): Buffer[] {
  const lines: Buffer[] = [];
  let start = 0;
  for (let index = 0; index < data.length; index++) {
    if (data[index] === 0x0a) {
      lines.push(data.subarray(start, index + 1));
      start = index + 1;
    }
  }
  if (start < data.length) lines.push(data.subarray(start));
  return lines;
}

function lineWithoutNewline(line: Buffer): Buffer {
  return line.length > 0 && line[line.length - 1] === 0x0a ? line.subarray(0, line.length - 1) : line;
}

function replaceLine(line: Buffer, text: string): Buffer {
  const newline = line.length > 0 && line[line.length - 1] === 0x0a ? Buffer.from("\n") : Buffer.alloc(0);
  return Buffer.concat([Buffer.from(text, "utf8"), newline]);
}

function containsLinePrefix(data: Buffer, prefix: string): boolean {
  return splitLines(data).some((line) => startsWithBytes(lineWithoutNewline(line), prefix));
}

export function hasBinaryDiffHeader(data: Buffer): boolean {
  let inHunk = false;
  for (const line of splitLines(data)) {
    const plain = lineWithoutNewline(line);
    if (startsWithBytes(plain, "diff --git ")) {
      inHunk = false;
      continue;
    }
    if (startsWithBytes(plain, "@@")) {
      inHunk = true;
      continue;
    }
    if (!inHunk && (startsWithBytes(plain, "Binary files ") || startsWithBytes(plain, "GIT binary patch"))) return true;
  }
  return false;
}

function stateOf(snapshot: Snapshot, path: string): SnapshotFileState {
  return { content: snapshot.files.get(path), mode: snapshot.modes.get(path), target: snapshot.targets.get(path) };
}

function equalState(a: SnapshotFileState, b: SnapshotFileState): boolean {
  return equalBytes(a.content, b.content) && a.mode === b.mode && a.target === b.target;
}

function gitMode(mode: number | undefined, symlink: boolean): string {
  if (symlink) return "120000";
  const permissions = (mode ?? 0o100644) & 0o777;
  return `100${permissions.toString(8).padStart(3, "0")}`;
}

function diffFile(runDir: string, path: string, before: SnapshotFileState, after: SnapshotFileState): Buffer {
  const temporary = join(runDir, "worker-diff", `diff-${randomBytes(8).toString("hex")}`);
  ensureRealDirectoryChain(temporary, runDir);
  const beforePresent = before.content !== undefined;
  const afterPresent = after.content !== undefined;
  const beforePath = beforePresent ? join(temporary, "before") : "/dev/null";
  const afterPath = afterPresent ? join(temporary, "after") : "/dev/null";
  const materialize = (targetPath: string, state: SnapshotFileState): void => {
    // Compare regular data files, never the links themselves. Symlink targets
    // are already captured as bytes; this avoids Git's delete+add typechange.
    writeRealFileAtomic(runDir, targetPath, state.content ?? Buffer.alloc(0));
    if (state.target === undefined && state.mode !== undefined) chmodSync(targetPath, state.mode & 0o777);
  };
  try {
    if (beforePresent) materialize(beforePath, before);
    if (afterPresent) materialize(afterPath, after);
    const outputPath = join(temporary, "diff-output");
    const outputFd = openSync(outputPath, "wx");
    let result: ReturnType<typeof spawnSync>;
    try {
      result = spawnSync("git", ["-c", "core.quotePath=false", "diff", "--no-index", "--no-color", "--", beforePath, afterPath], {
        cwd: runDir,
        env: gitEnv(),
        timeout: 10000,
        maxBuffer: 1024 * 1024,
        stdio: ["ignore", outputFd, "pipe"],
      });
    } finally {
      closeSync(outputFd);
    }
    if (result.error) throw result.error;
    if (result.status !== 0 && result.status !== 1) {
      throw new Error(`git diff --no-index failed for ${path}: ${result.stderr?.toString("utf8") ?? result.status}`);
    }
    let output = readFileSync(outputPath);
    const beforeMode = before.target !== undefined ? "120000" : gitMode(before.mode, false);
    const afterMode = after.target !== undefined ? "120000" : gitMode(after.mode, false);
    if (output.length > 0 && beforeMode !== afterMode &&
        !containsLinePrefix(output, "old mode ") && !containsLinePrefix(output, "new mode ")) {
      const modeLines = splitLines(output);
      const header = modeLines.findIndex((line) => startsWithBytes(lineWithoutNewline(line), "diff --git "));
      if (header >= 0) {
        modeLines.splice(header + 1, 0, Buffer.from(`old mode ${beforeMode}\nnew mode ${afterMode}\n`, "utf8"));
        output = Buffer.concat(modeLines);
      }
    }
    if (hasBinaryDiffHeader(output)) {
      throw new Error(`binary diff output is not supported for ${path}`);
    }
    if (output.length === 0 && (before.mode !== after.mode || before.target !== after.target)) {
      const beforeSymlink = before.target !== undefined;
      const afterSymlink = after.target !== undefined;
      const lines = [
        `diff --git ${path} ${path}`,
        `old mode ${gitMode(before.mode, beforeSymlink)}`,
        `new mode ${gitMode(after.mode, afterSymlink)}`,
      ];
      if (before.target !== after.target && !equalBytes(before.content, after.content)) {
        lines.push(
          `--- ${beforePresent ? path : "/dev/null"}`,
          `+++ ${afterPresent ? path : "/dev/null"}`,
          "@@ -1 +1 @@",
          `-${before.target ?? before.content?.toString("utf8") ?? ""}`,
          `+${after.target ?? after.content?.toString("utf8") ?? ""}`,
        );
      }
      output = Buffer.from(`${lines.join("\n")}\n`, "utf8");
    }
    const lines = splitLines(output);
    let headerStage = 0;
    for (let index = 0; index < lines.length; index++) {
      const line = lineWithoutNewline(lines[index]);
      if (headerStage === 0 && startsWithBytes(line, "diff --git ")) {
        lines[index] = replaceLine(lines[index], `diff --git ${path} ${path}`);
        headerStage = 1;
      } else if (headerStage === 1 && startsWithBytes(line, "--- ")) {
        lines[index] = replaceLine(lines[index], beforePresent ? `--- ${path}` : "--- /dev/null");
        headerStage = 2;
      } else if (headerStage === 2 && startsWithBytes(line, "+++ ")) {
        lines[index] = replaceLine(lines[index], afterPresent ? `+++ ${path}` : "+++ /dev/null");
        headerStage = 3;
      } else if (startsWithBytes(line, "@@")) {
        headerStage = 3;
      }
    }
    const diff = Buffer.concat(lines);
    assertValidUtf8(diff);
    return diff;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function isRunControlPath(runDir: string, path: string): boolean {
  return isWorkerRunControlPath(runDir, path);
}

function journalDiagnostics(journal: JournalSnapshot): string[] {
  const diagnostics: string[] = [];
  if (journal.writers.length === 0) diagnostics.push("worker journal is absent");
  if (journal.writers.some((writer) => writer.state === "open")) diagnostics.push("worker journal has an active writer");
  if (!journal.writers.some((writer) => writer.state === "ended")) diagnostics.push("worker journal has no completed writer");
  if (journal.malformedRecords > 0) diagnostics.push(`worker journal has ${journal.malformedRecords} malformed record(s)`);
  if (journal.tornTails.length > 0) diagnostics.push(`worker journal has ${journal.tornTails.length} torn tail(s)`);
  if (journal.openCalls.length > 0) diagnostics.push(`worker journal has ${journal.openCalls.length} open call(s)`);
  if (journal.records.some((record) => record.kind === "tool_end" && record.status === "orphan_crashed")) {
    diagnostics.push("worker journal contains an orphaned crashed-writer call");
  }
  return diagnostics;
}

function groupCalls(journal: JournalSnapshot): Map<string, CallGroup> {
  const groups = new Map<string, CallGroup>();
  for (const group of groupWorkerJournalCalls(journal.records)) {
    const call: CallGroup = { callId: group.callId };
    for (const record of group.records) {
      if (record.kind === "tool_start") call.start = record;
      else if (record.kind === "tool_before") call.before = record;
      else if (record.kind === "tool_after") call.after = record;
      else if (record.kind === "tool_end") call.end = record;
    }
    groups.set(group.key, call);
  }
  return groups;
}

function siblingPaths(siblingDir: string, runId: string): Set<string> {
  try {
    const manifest = JSON.parse(readRealFile(workerDiffManifestPath(siblingDir), siblingDir).toString("utf8")) as {
      status?: unknown;
      files?: unknown;
    };
    if (manifest.status === "complete" && Array.isArray(manifest.files)) {
      return new Set(manifest.files.filter((path): path is string => typeof path === "string"));
    }
  } catch {
    // A sibling without a manifest is still inspected through its journal.
  }

  const paths = new Set<string>();
  try {
    const journal = readWorkerJournalForRun(siblingDir, runId);
    for (const call of groupWorkerJournalCalls(journal.records)) {
      const beforeId = call.records.find((record) => record.kind === "tool_before")?.snapshotId;
      const afterId = call.records.find((record) => record.kind === "tool_after")?.snapshotId;
      if (!beforeId || !afterId) continue;
      const before = readSnapshot(siblingDir, beforeId);
      const after = readSnapshot(siblingDir, afterId);
      const changed = new Set<string>([...before.files.keys(), ...after.files.keys()]);
      for (const path of changed) {
        if (!equalState(stateOf(before, path), stateOf(after, path))) paths.add(path);
      }
    }
  } catch {
    // Unreadable siblings are ignored rather than guessed about.
  }
  return paths;
}

function overlappingSibling(record: Candidate, meta: Meta, workspaceRoot: string): boolean {
  const sibling = record.rec;
  if (sibling.agent !== "worker" || sibling.runId === meta.runId) return false;
  if (sibling.rootSessionId !== meta.rootSessionId || sibling.environment !== meta.environment) return false;
  if (typeof sibling.startedAt !== "number" || typeof meta.startedAt !== "number") return false;
  const siblingFinished = typeof sibling.finishedAt === "number" ? sibling.finishedAt : Number.POSITIVE_INFINITY;
  const currentFinished = meta.finishedAt ?? Number.POSITIVE_INFINITY;
  if (siblingFinished < meta.startedAt || currentFinished < sibling.startedAt) return false;
  try {
    const siblingMeta = readMeta(record.dir, sibling.runId);
    return siblingMeta.workspaceRoot === workspaceRoot;
  } catch {
    return false;
  }
}

function verifiedComplete(runDir: string, fingerprint?: string): boolean {
  try {
    const bundle = readWorkerDiffBundle(runDir);
    if (fingerprint !== undefined && bundle.manifest.journalFingerprint !== fingerprint) return false;
    const meta = readMeta(runDir, bundle.manifest.runId);
    if (bundle.manifest.runId !== meta.runId || bundle.manifest.task !== meta.task ||
        bundle.manifest.cwd !== meta.cwd || bundle.manifest.environment !== meta.environment) return false;
    if (!within(bundle.manifest.workspaceRoot, meta.cwd) && bundle.manifest.workspaceRoot !== meta.cwd) return false;
    const baseline = readWorkerBaselineState(runDir);
    if (baseline.present) {
      if (baseline.error || baseline.diagnostics.length > 0) return false;
      if (baseline.root === undefined) return bundle.manifest.workspaceRoot === meta.cwd;
      return bundle.manifest.workspaceRoot === baseline.root;
    }
    return true;
  } catch {
    return false;
  }
}

function readLockState(path: string, base: string): { token?: string; pid?: unknown; at?: unknown; mtimeMs: number; malformed?: boolean } | undefined {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile()) return undefined;
  } catch {
    return undefined;
  }
  try {
    const value = JSON.parse(readRealFile(path, base).toString("utf8")) as { token?: unknown; pid?: unknown; at?: unknown };
    return {
      token: typeof value.token === "string" ? value.token : undefined,
      pid: value.pid,
      at: value.at,
      mtimeMs: stat.mtimeMs,
    };
  } catch {
    return { mtimeMs: stat.mtimeMs, malformed: true };
  }
}

function staleLock(path: string, base: string): { token?: string } | undefined {
  const state = readLockState(path, base);
  if (!state) return undefined;
  const aged = typeof state.at === "number" && Date.now() - state.at > 60_000 || Date.now() - state.mtimeMs > 60_000;
  if (state.malformed) return aged ? { token: state.token } : undefined;
  if (typeof state.pid === "number" && Number.isInteger(state.pid) && state.pid > 0) {
    try {
      process.kill(state.pid, 0);
      // A live PID, including one recycled after the lock was written, is not
      // reclaimed merely because the lock is old.
      return undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return { token: state.token };
      return undefined;
    }
  }
  return aged ? { token: state.token } : undefined;
}

/** Move a lock aside, deleting it only when its token still matches. */
function quarantineLock(path: string, base: string, expectedToken?: string): boolean {
  const quarantine = join(dirname(path), `.finalizer-lock-${randomBytes(8).toString("hex")}.quarantine`);
  try {
    renameSync(path, quarantine);
  } catch {
    return false;
  }
  try {
    const state = readLockState(quarantine, base);
    const matches = state !== undefined && state.token === expectedToken;
    if (matches) {
      rmSync(quarantine, { force: true });
      return true;
    }
    let restored = false;
    try {
      linkSync(quarantine, path);
      restored = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
    }
    if (restored) rmSync(quarantine, { force: true });
    return false;
  } catch {
    try { linkSync(quarantine, path); } catch { /* leave the quarantine for stale recovery */ }
    return false;
  }
}

function acquireLock(runDir: string): Lock | undefined {
  const path = workerDiffFinalizerLockPath(runDir);
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = randomBytes(16).toString("hex");
    try {
      writeRealFileExclusive(
        runDir,
        path,
        JSON.stringify({ token, runId: basename(runDir), pid: process.pid, at: Date.now() }),
      );
      return { token, path, base: runDir };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (attempt === 0) {
        const stale = staleLock(path, runDir);
        if (stale && quarantineLock(path, runDir, stale.token)) continue;
      }
      return undefined;
    }
  }
  return undefined;
}

function releaseLock(lock: Lock): void {
  try {
    quarantineLock(lock.path, lock.base, lock.token);
  } catch {
    // A replaced or unreadable lock is left for stale-lock recovery.
  }
}

function incompleteManifest(meta: Meta, journal: JournalSnapshot, diagnostics: string[], fileErrors: Record<string, string[]>): WorkerDiffManifest {
  return {
    version: 1,
    runId: meta.runId,
    cwd: meta.cwd,
    task: meta.task,
    workspaceRoot: meta.cwd,
    environment: meta.environment,
    status: "incomplete",
    files: [],
    ambiguous: [],
    bundleSha256: "",
    bundleBytes: 0,
    journalFingerprint: journal.fingerprint,
    diagnostics,
    fileErrors,
  };
}

export function invalidateWorkerDiff(input: { runDir: string; runId: string; diagnostic: string }): void {
  if (!COMPATIBLE_RUN_ID_PATTERN.test(input.runId)) return;
  let lock: Lock | undefined;
  try {
    lock = acquireLock(input.runDir);
  } catch {
    // Bundle removal below still fails the complete pair closed.
  }
  try {
    if (lock) {
      try {
        const journal = readWorkerJournalForRun(input.runDir, input.runId);
        const meta = readMeta(input.runDir, input.runId);
        atomicWrite(
          input.runDir,
          workerDiffManifestPath(input.runDir),
          `${JSON.stringify(incompleteManifest(meta, journal, [input.diagnostic], {}), null, 2)}\n`,
        );
      } catch {
        // If provenance cannot be read, do not perform an unlocked manifest rewrite.
      }
    }
  } finally {
    try {
      removeRealFile(workerDiffBundlePath(input.runDir), dirname(input.runDir));
    } catch {
      // The incomplete manifest and missing bundle still fail authorization closed.
    }
    if (lock) releaseLock(lock);
  }
}


export function finalizeWorkerDiff(input: {
  runDir: string;
  runId: string;
  runDirBases?: readonly string[];
}): void {
  if (!COMPATIBLE_RUN_ID_PATTERN.test(input.runId)) return;
  const runDir = input.runDir;
  let lock: Lock | undefined;
  let meta: Meta | undefined;
  let journal: JournalSnapshot | undefined;
  try {
    journal = readWorkerJournalForRun(runDir, input.runId);
    if (verifiedComplete(runDir, journal.fingerprint)) return;
    lock = acquireLock(runDir);
    if (!lock) return;
    journal = readWorkerJournalForRun(runDir, input.runId);
    meta = readMeta(runDir, input.runId);
    if (verifiedComplete(runDir, journal.fingerprint)) return;

    const fatal: string[] = journalDiagnostics(journal);
    const notes: string[] = [];
    const fileErrors: Record<string, string[]> = {};
    const files = new Set<string>();
    const ambiguous = new Set<string>();
    const chunks: Buffer[] = [];
    const groups = groupCalls(journal);
    const baseline = readWorkerBaselineState(runDir);
    if (baseline.present && baseline.error) fatal.push(`baseline snapshot is unreadable: ${baseline.error}`);
    fatal.push(...baseline.diagnostics.map((diagnostic) => `baseline capture diagnostic: ${diagnostic}`));
    const rootlessBaseline = baseline.present && !baseline.error && baseline.root === undefined;
    if (rootlessBaseline) notes.push("rootless legacy baseline; using validated meta.cwd fallback");
    let workspaceRoot: string | undefined = rootlessBaseline ? meta.cwd : baseline.root;
    let previousAfter: Snapshot | undefined;

    for (const [key, group] of groups) {
      const callId = group.callId;
      if (group.end?.kind === "tool_end" && group.end.status === "not_executed") continue;
      if (!group.start || !group.before?.snapshotId || !group.after?.snapshotId) {
        fatal.push(`missing a before/after snapshot for ${callId}`);
        previousAfter = undefined;
        continue;
      }
      let before: Snapshot;
      let after: Snapshot;
      try {
        before = readSnapshot(runDir, group.before.snapshotId);
        after = readSnapshot(runDir, group.after.snapshotId);
      } catch (error) {
        fileErrors[callId] = [error instanceof Error ? error.message : String(error)];
        previousAfter = undefined;
        continue;
      }
      const candidateRoot = before.root ?? after.root;
      if (before.root && after.root && before.root !== after.root) {
        fatal.push(`snapshot roots disagree for ${callId}`);
      }
      if (rootlessBaseline) {
        if (candidateRoot && candidateRoot !== meta.cwd) {
          fatal.push(`snapshot root disagrees with the rootless legacy baseline for ${callId}`);
        }
        if (!before.root || !after.root) notes.push(`snapshot without a root used the legacy meta.cwd fallback for ${callId}`);
      } else if (baseline.root) {
        if ((before.root && before.root !== baseline.root) || (after.root && after.root !== baseline.root)) {
          fatal.push(`snapshot root disagrees with the baseline root for ${callId}`);
        }
        if (!before.root || !after.root) notes.push(`snapshot without a root used the baseline root for ${callId}`);
      } else if (candidateRoot) {
        if (workspaceRoot && workspaceRoot !== candidateRoot) fatal.push(`workspace root changed for ${callId}`);
        if (!workspaceRoot) {
          if (!within(candidateRoot, meta.cwd) && candidateRoot !== meta.cwd) {
            fatal.push(`snapshot root does not contain the worker cwd: ${candidateRoot}`);
          }
          workspaceRoot = candidateRoot;
        }
      } else {
        notes.push(`legacy snapshot has no root; using meta.cwd for ${callId}`);
      }
      const root = workspaceRoot ?? meta.cwd;
      const strictRunControl = baseline.present || before.root !== undefined || after.root !== undefined;
      fatal.push(...before.diagnostics.map((diagnostic) => `capture diagnostic: ${diagnostic}`));
      fatal.push(...after.diagnostics.map((diagnostic) => `capture diagnostic: ${diagnostic}`));
      const paths = new Set<string>([...before.files.keys(), ...after.files.keys()]);
      for (const path of paths) {
        if (!within(root, path) || (strictRunControl && isRunControlPath(runDir, path)) || relative(root, path).split(sep).includes(".git")) {
          fileErrors[path] = [`path is outside the worker workspace, is run-control state, or is .git metadata: ${path}`];
          continue;
        }
        const beforeState = stateOf(before, path);
        const afterState = stateOf(after, path);
        if (equalState(beforeState, afterState)) continue;
        if (
          previousAfter &&
          previousAfter.root === before.root &&
          !equalState(stateOf(previousAfter, path), beforeState)
        ) {
          ambiguous.add(path);
          notes.push(`external drift before ${callId} on ${path}`);
        }
        try {
          const diff = diffFile(runDir, path, beforeState, afterState);
          if (diff.length > 0) {
            files.add(path);
            chunks.push(diff);
          }
        } catch (error) {
          fileErrors[path] = [error instanceof Error ? error.message : String(error)];
        }
      }
      previousAfter = after;
    }

    const root = workspaceRoot ?? meta.cwd;
    if (!within(root, meta.cwd) && root !== meta.cwd) fatal.push(`workspace root does not contain the worker cwd: ${root}`);
    if (input.runDirBases && input.runDirBases.length > 0 && root) {
      let candidates: Candidate[] = [];
      try {
        candidates = listRunCandidates([...input.runDirBases]);
      } catch {
        candidates = [];
      }
      for (const candidate of candidates) {
        if (!overlappingSibling(candidate, meta, root)) continue;
        const touched = siblingPaths(candidate.dir, candidate.rec.runId);
        for (const path of files) {
          if (touched.has(path)) {
            ambiguous.add(path);
            notes.push(`overlapping sibling ${candidate.rec.runId} touched ${path}`);
          }
        }
      }
    }

    let journalDrift = false;
    try {
      const latest = readWorkerJournalForRun(runDir, input.runId);
      if (latest.fingerprint !== journal.fingerprint) {
        journalDrift = true;
        journal = latest;
        fatal.push("worker journal changed during finalization");
      }
    } catch (error) {
      journalDrift = true;
      fatal.push(`worker journal could not be rechecked: ${error instanceof Error ? error.message : String(error)}`);
    }
    const status = fatal.length > 0 || Object.keys(fileErrors).length > 0 ? "incomplete" : "complete";
    const diff = Buffer.concat(chunks);
    const manifest: WorkerDiffManifest = {
      version: 1,
      runId: meta.runId,
      cwd: meta.cwd,
      task: meta.task,
      workspaceRoot: root,
      environment: meta.environment,
      status,
      files: [...files].sort((a, b) => a.localeCompare(b)),
      ambiguous: [...ambiguous].sort((a, b) => a.localeCompare(b)),
      bundleSha256: status === "complete" ? hash(diff) : "",
      bundleBytes: status === "complete" ? diff.length : 0,
      journalFingerprint: journal.fingerprint,
      diagnostics: [...fatal, ...notes],
      fileErrors,
    };
    if (status === "complete") atomicWrite(runDir, workerDiffBundlePath(runDir), diff);
    else if (journalDrift) removeRealFile(workerDiffBundlePath(runDir), dirname(runDir));
    atomicWrite(runDir, workerDiffManifestPath(runDir), `${JSON.stringify(manifest, null, 2)}\n`);
  } catch (error) {
    if (lock && journal) {
      try {
        const fallbackMeta: Meta = { runId: input.runId, agent: "worker", task: "", cwd: "", workspaceRoot: "", environment: "local", status: "incomplete" };
        const safeMeta = meta ?? fallbackMeta;
        if (!verifiedComplete(runDir)) {
          atomicWrite(
            runDir,
            workerDiffManifestPath(runDir),
            `${JSON.stringify(incompleteManifest(safeMeta, journal, [error instanceof Error ? error.message : String(error)], {}), null, 2)}\n`,
          );
        }
      } catch {
        // Completion remains best-effort; a valid existing bundle is never replaced.
      }
    }
  } finally {
    if (lock) releaseLock(lock);
  }
}

export function readWorkerDiffBundle(runDir: string): { manifest: WorkerDiffManifest; diff: Buffer } {
  assertRealDirectoryChain(dirname(workerDiffManifestPath(runDir)), runDir);
  assertRealFile(workerDiffManifestPath(runDir), runDir);
  assertRealDirectoryChain(dirname(workerDiffBundlePath(runDir)), runDir);
  assertRealFile(workerDiffBundlePath(runDir), runDir);
  const value: unknown = JSON.parse(readRealFile(workerDiffManifestPath(runDir), runDir).toString("utf8"));
  if (typeof value !== "object" || value === null) throw new TypeError("invalid worker diff manifest");
  const manifest = value as WorkerDiffManifest;
  if (manifest.version !== 1 || !COMPATIBLE_RUN_ID_PATTERN.test(manifest.runId) || manifest.status !== "complete") {
    throw new TypeError("worker diff bundle is incomplete or invalid");
  }
  if (!Array.isArray(manifest.files) || manifest.files.some((file) => typeof file !== "string" || CONTROL_PATTERN.test(file) || !isAbsoluteNormalized(file)) ||
      !Array.isArray(manifest.ambiguous) || manifest.ambiguous.some((file) => typeof file !== "string" || CONTROL_PATTERN.test(file)) ||
      !Array.isArray(manifest.diagnostics) || manifest.diagnostics.some((line) => typeof line !== "string") ||
      (manifest.fileErrors && Object.keys(manifest.fileErrors).length > 0)) {
    throw new TypeError("worker diff bundle manifest is invalid");
  }
  const diff = readRealFile(workerDiffBundlePath(runDir), runDir);
  if (manifest.bundleSha256 !== hash(diff) || manifest.bundleBytes !== diff.length) {
    throw new TypeError("worker diff bundle integrity check failed");
  }
  assertValidUtf8(diff);
  if (hasBinaryDiffHeader(diff)) throw new TypeError("worker diff bundle contains a binary header");
  return { manifest, diff };
}
