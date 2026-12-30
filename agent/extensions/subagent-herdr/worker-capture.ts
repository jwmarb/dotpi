import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { gitEnv } from "../lib/git-env.js";
import { LOCAL_ENV } from "../lib/remote-env.js";
import { RUN_ID_PATTERN } from "../lib/run-identity.js";
import {
  workerDiffSnapshotDir,
  workerDiffSnapshotIndexPath,
  workerDiffSnapshotObjectPath,
} from "./rundir.js";
import { openWorkerJournal } from "./worker-journal.js";
import type {
  CaptureIO,
  WorkerDiffHookAPI,
  WorkerJournalWriter,
  WorkerToolEndEvent,
  WorkerToolStartEvent,
} from "./worker-artifacts.js";

const MUTATING_TOOLS = new Set(["write", "edit", "bash", "powershell"]);

function isAbsoluteNormalized(path: string): boolean {
  return isAbsolute(path) && resolve(path) === path;
}

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function atomicWrite(path: string, data: Buffer | string): void {
  mkdirSync(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 5; attempt++) {
    const temporary = join(dirname(path), `.worker-capture-${randomBytes(8).toString("hex")}.tmp`);
    let fd: number;
    try {
      fd = openSync(temporary, "wx");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    try {
      const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
      let offset = 0;
      while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset, null);
      fsyncSync(fd);
      closeSync(fd);
      const { renameSync } = require("node:fs") as typeof import("node:fs");
      renameSync(temporary, path);
      return;
    } catch (error) {
      try { closeSync(fd); } catch { /* already closed */ }
      try { rmSync(temporary, { force: true }); } catch { /* best effort */ }
      throw error;
    }
  }
  throw new Error(`could not write ${path}`);
}

async function writeSnapshot(runDir: string, snapshotId: string, files: Map<string, Buffer>): Promise<void> {
  const snapshotDir = workerDiffSnapshotDir(runDir, snapshotId);
  mkdirSync(snapshotDir, { recursive: true });
  const entries = [...files.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([path, content]) => {
    const hash = sha256(content);
    atomicWrite(workerDiffSnapshotObjectPath(runDir, snapshotId, hash), content);
    return { path, sha256: hash };
  });
  atomicWrite(
    workerDiffSnapshotIndexPath(runDir, snapshotId),
    `${JSON.stringify({ version: 1, files: entries }, null, 2)}\n`,
  );
}

function filterSnapshot(runDir: string, root: string, files: Map<string, Buffer>): Map<string, Buffer> {
  const control = join(runDir, "worker-diff");
  const filtered = new Map<string, Buffer>();
  for (const [path, content] of [...files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (path === control || path.startsWith(`${control}${sep}`)) continue;
    const rel = relative(root, path);
    if (!rel || rel.startsWith(`..${sep}`) || rel === "..") continue;
    if (rel.split(sep)[0] === ".git") continue;
    filtered.set(path, content);
  }
  return filtered;
}

function localGitRoot(cwd: string): string | undefined {
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd,
    env: gitEnv(),
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 1024 * 1024,
  });
  if (result.status === 0) {
    const root = (result.stdout ?? "").trim();
    if (isAbsoluteNormalized(root)) return root;
    throw new Error(`git rev-parse --show-toplevel returned an invalid root for ${cwd}`);
  }
  if (String(result.stderr ?? "").includes("not a git repository")) return undefined;
  throw new Error(
    `git rev-parse --show-toplevel failed for ${cwd}: ${result.error?.message ?? result.stderr ?? result.status}`,
  );
}

function walkSnapshot(root: string): Map<string, Buffer> {
  const rootStat = lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error(`capture root is not a directory: ${root}`);
  const files = new Map<string, Buffer>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".git") continue;
      const path = join(dir, entry.name);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) walk(path);
      else if (stat.isFile()) files.set(path, readFileSync(path));
    }
  };
  walk(root);
  return new Map([...files.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

function createLocalCaptureIO(): CaptureIO {
  return {
    async gitRoot(cwd) {
      return localGitRoot(cwd);
    },
    async snapshot(root) {
      if (!isAbsoluteNormalized(root)) throw new TypeError(`capture root must be absolute and normalized: ${root}`);
      return walkSnapshot(root);
    },
  };
}

function createRemoteCaptureIO(environment: string): CaptureIO {
  const unavailable = (): never => {
    throw new Error(
      `worker capture for remote environment '${environment}' is unavailable; refusing local fallback`,
    );
  };
  return {
    async gitRoot(): Promise<string | undefined> {
      return unavailable();
    },
    async snapshot(): Promise<Map<string, Buffer>> {
      return unavailable();
    },
  };
}

export function createCaptureIO(environment: string): CaptureIO {
  return environment === LOCAL_ENV ? createLocalCaptureIO() : createRemoteCaptureIO(environment);
}

async function resolveRoot(io: CaptureIO, cwd: string, environment: string): Promise<string> {
  const root = await io.gitRoot(cwd, environment);
  if (root === undefined) return cwd;
  if (!isAbsoluteNormalized(root)) throw new TypeError(`capture returned an invalid root: ${root}`);
  return root;
}

export async function captureWorkerBaseline(input: {
  runDir: string;
  runId: string;
  task: string;
  cwd: string;
  environment: string;
  io?: CaptureIO;
}): Promise<void> {
  if (!isAbsoluteNormalized(input.runDir)) throw new TypeError("worker capture runDir must be absolute and normalized");
  if (!RUN_ID_PATTERN.test(input.runId)) throw new TypeError("invalid worker run id");
  if (!isAbsoluteNormalized(input.cwd)) throw new TypeError("worker capture cwd must be absolute and normalized");
  const io = input.io ?? createCaptureIO(input.environment);
  const root = await resolveRoot(io, input.cwd, input.environment);
  const files = filterSnapshot(input.runDir, root, await io.snapshot(root, input.environment));
  await writeSnapshot(input.runDir, "baseline", files);
}

export function registerWorkerDiffHooks(
  api: WorkerDiffHookAPI,
  env: NodeJS.ProcessEnv,
): WorkerJournalWriter | undefined {
  const runDir = env.PI_SUBAGENT_RUN_DIR;
  const runId = env.PI_SUBAGENT_RUN_ID;
  if (
    env.PI_SUBAGENT_AGENT !== "worker" ||
    !runDir ||
    !runId ||
    !RUN_ID_PATTERN.test(runId) ||
    !isAbsoluteNormalized(runDir)
  ) {
    return undefined;
  }

  let writer: WorkerJournalWriter;
  try {
    writer = openWorkerJournal({ runDir, runId });
  } catch {
    return undefined;
  }

  const environment = env.PI_REMOTE_ENV ?? LOCAL_ENV;
  const io = createCaptureIO(environment);
  let rootPromise: Promise<string> | undefined;
  const root = (): Promise<string> => {
    rootPromise ??= io
      .gitRoot(process.cwd(), environment)
      .then((resolved) => resolved ?? process.cwd())
      .catch(() => process.cwd());
    return rootPromise;
  };
  let counter = 0;
  const pending = new Set<string>();
  const isMutating = (event: WorkerToolStartEvent): boolean => MUTATING_TOOLS.has(event.toolName);

  const takeSnapshot = async (kind: "before" | "after"): Promise<string | undefined> => {
    try {
      const resolvedRoot = await root();
      const snapshotId = `tool-${++counter}-${kind}`;
      const files = filterSnapshot(runDir, resolvedRoot, await io.snapshot(resolvedRoot, environment));
      await writeSnapshot(runDir, snapshotId, files);
      return snapshotId;
    } catch {
      return undefined;
    }
  };

  api.on("tool_execution_start", (event) => {
    if (!isMutating(event)) return;
    pending.add(event.toolCallId);
    try {
      writer.startTool(event);
    } catch {
      // A closed writer must never break tool execution.
    }
  });

  api.on("tool_call", async (event) => {
    if (!isMutating(event)) return;
    pending.add(event.toolCallId);
    const snapshotId = await takeSnapshot("before");
    if (snapshotId) {
      try {
        writer.beforeTool(event, snapshotId);
      } catch {
        // Snapshot/journal failures are recorded at finalization.
      }
    }
  });

  api.on("tool_result", async (event) => {
    if (!isMutating(event)) return;
    pending.add(event.toolCallId);
    const snapshotId = await takeSnapshot("after");
    if (snapshotId) {
      try {
        writer.afterTool(event, snapshotId);
      } catch {
        // Snapshot/journal failures are recorded at finalization.
      }
    }
  });

  api.on("tool_execution_end", (event: WorkerToolEndEvent) => {
    if (!pending.delete(event.toolCallId)) return;
    try {
      writer.endTool(event);
    } catch {
      // Closure is best-effort; finalization marks missing closures incomplete.
    }
  });

  api.on("agent_end", () => {
    try {
      writer.boundary("turn_boundary");
    } catch {
      // Turn boundaries are diagnostic only.
    }
  });
  api.on("session_shutdown", () => {
    // Finalization owns writer_end so the sidecar order stays in child-done.
  });

  return writer;
}
