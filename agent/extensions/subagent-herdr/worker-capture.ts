import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, readdirSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { gitEnv } from "../lib/git-env.js";
import { pendingWatchIds as pendingWatchIdsImport } from "../lib/on-halt-watches.js";
import { LOCAL_ENV } from "../lib/remote-env.js";
import { COMPATIBLE_RUN_ID_PATTERN } from "../lib/run-identity.js";
import {
  ensureRealDirectoryChain,
  isWorkerRunControlPath,
  readRealFile,
  workerDiffSnapshotDir,
  writeRealFileAtomic,
  writeRealFileExclusive,
  workerDiffSnapshotIndexPath,
  workerDiffSnapshotObjectPath,
} from "./rundir.js";
import { openWorkerJournal } from "./worker-journal.js";
import { readWorkerBaselineState } from "./worker-diff.js";
import type {
  CaptureIO,
  WorkerDiffHookAPI,
  WorkerDiffCaptureHandle,
  WorkerJournalWriter,
  WorkerToolEndEvent,
  WorkerToolStartEvent,
} from "./worker-artifacts.js";

const MUTATING_TOOLS = new Set(["write", "edit", "bash", "powershell", "on_halt"]);

interface DetailedSnapshot {
  files: Map<string, Buffer>;
  modes: Map<string, number>;
  targets: Map<string, string>;
  diagnostics: string[];
  nonGit: boolean;
  captureError?: string;
}

interface DetailedCaptureIO extends CaptureIO {
  snapshotDetailed?(root: string, host?: string): Promise<DetailedSnapshot>;
}

const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;

function isAbsoluteNormalized(path: string): boolean {
  return isAbsolute(path) && resolve(path) === path;
}

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function atomicWrite(runDir: string, path: string, data: Buffer | string): void {
  writeRealFileAtomic(runDir, path, data);
}

function emptySnapshot(): DetailedSnapshot {
  return { files: new Map(), modes: new Map(), targets: new Map(), diagnostics: [], nonGit: false };
}

async function writeSnapshot(runDir: string, snapshotId: string, root: string | undefined, snapshot: DetailedSnapshot): Promise<void> {
  const indexPath = workerDiffSnapshotIndexPath(runDir, snapshotId);
  const snapshotDir = workerDiffSnapshotDir(runDir, snapshotId);
  ensureRealDirectoryChain(join(snapshotDir, "objects"), runDir);
  const entries = [...snapshot.files.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([path, content]) => {
    if (CONTROL_PATTERN.test(path) || (snapshot.targets.get(path) !== undefined && CONTROL_PATTERN.test(snapshot.targets.get(path)!))) {
      throw new TypeError(`capture path contains control characters: ${path}`);
    }
    const hash = sha256(content);
    atomicWrite(runDir, workerDiffSnapshotObjectPath(runDir, snapshotId, hash), content);
    return {
      path,
      sha256: hash,
      ...(snapshot.modes.has(path) ? { mode: snapshot.modes.get(path) } : {}),
      ...(snapshot.targets.has(path) ? { target: snapshot.targets.get(path) } : {}),
    };
  });
  writeRealFileExclusive(runDir, indexPath, `${JSON.stringify({
    version: 1,
    ...(root !== undefined ? { root } : {}),
    files: entries,
    ...(snapshot.diagnostics.length > 0 ? { diagnostics: snapshot.diagnostics } : {}),
    ...(snapshot.nonGit ? { nonGit: true } : {}),
    ...(snapshot.captureError ? { captureError: snapshot.captureError } : {}),
  }, null, 2)}\n`);
}

function filterSnapshot(runDir: string, root: string, snapshot: DetailedSnapshot): DetailedSnapshot {
  const filtered = emptySnapshot();
  filtered.diagnostics.push(...snapshot.diagnostics);
  filtered.nonGit = snapshot.nonGit;
  for (const [path, content] of [...snapshot.files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (isWorkerRunControlPath(runDir, path)) continue;
    const rel = relative(root, path);
    if (!rel || rel.startsWith(`..${sep}`) || rel === "..") {
      filtered.diagnostics.push(`capture entry is outside the workspace root: ${path}`);
      continue;
    }
    if (rel.split(sep).includes(".git")) continue;
    filtered.files.set(path, content);
    if (snapshot.modes.has(path)) filtered.modes.set(path, snapshot.modes.get(path)!);
    if (snapshot.targets.has(path)) filtered.targets.set(path, snapshot.targets.get(path)!);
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

function walkSnapshotDetailed(root: string): DetailedSnapshot {
  const rootStat = lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error(`capture root is not a directory: ${root}`);
  const snapshot = emptySnapshot();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".git") continue;
      const path = join(dir, entry.name);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) {
        const target = readlinkSync(path);
        snapshot.files.set(path, Buffer.from(target));
        snapshot.modes.set(path, 0o120000);
        snapshot.targets.set(path, target);
      } else if (stat.isDirectory()) {
        walk(path);
      } else if (stat.isFile()) {
        snapshot.files.set(path, readFileSync(path));
        snapshot.modes.set(path, stat.mode);
      } else {
        snapshot.diagnostics.push(`special file cannot be captured without following it: ${path}`);
      }
    }
  };
  walk(root);
  snapshot.files = new Map([...snapshot.files.entries()].sort(([a], [b]) => a.localeCompare(b)));
  return snapshot;
}

function createLocalCaptureIO(): DetailedCaptureIO {
  return {
    async gitRoot(cwd) {
      return localGitRoot(cwd);
    },
    async snapshot(root) {
      if (!isAbsoluteNormalized(root)) throw new TypeError(`capture root must be absolute and normalized: ${root}`);
      const snapshot = walkSnapshotDetailed(root);
      // The legacy CaptureIO contract remains file-content-only and does not follow links.
      for (const path of snapshot.targets.keys()) snapshot.files.delete(path);
      return snapshot.files;
    },
    async snapshotDetailed(root) {
      if (!isAbsoluteNormalized(root)) throw new TypeError(`capture root must be absolute and normalized: ${root}`);
      return walkSnapshotDetailed(root);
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

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function diagnoseCapturePath(toolName: string, input: unknown, cwd: string, root: string): string[] {
  if (toolName !== "write" && toolName !== "edit") return [];
  const value = input as { path?: unknown; filePath?: unknown } | undefined;
  const raw = value?.path ?? value?.filePath;
  if (typeof raw !== "string" || raw.length === 0) return [`${toolName} has no explicit capture path`];
  const target = resolve(cwd, raw);
  return inside(root, target) ? [] : [`${toolName} path is outside the capture root: ${raw}`];
}

/**
 * Limited non-git shell diagnosis. It deliberately flags only explicit outside
 * destinations and dynamic destinations whose extent cannot be established.
 */
function shellWords(command: string): string[] {
  const words: string[] = [];
  let word = "";
  let quote: string | undefined;
  let escaped = false;
  for (const char of command) {
    if (escaped) {
      word += char;
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = undefined;
      else word += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (word) words.push(word);
      word = "";
    } else {
      word += char;
    }
  }
  if (escaped) word += "\\";
  if (word) words.push(word);
  return words;
}

/** Limited non-git shell diagnosis with explicit, bounded destination checks. */
export function classifyNonGitCommand(toolName: string, input: unknown, cwd: string, root: string): string[] {
  const direct = diagnoseCapturePath(toolName, input, cwd, root);
  if (direct.length > 0) return direct;
  if (toolName !== "bash" && toolName !== "powershell" && toolName !== "on_halt") return [];
  const value = input as { command?: unknown; script?: unknown } | undefined;
  const command = value?.command ?? value?.script;
  if (typeof command !== "string" || command.length === 0) return [`${toolName} has no command text to classify`];
  if (!/(?:>>|>|\b(?:rm|mv|cp|mkdir|touch|tee)\b|\bsed\s+-i\b|Set-Content|Add-Content)/.test(command)) return [];
  const diagnostics: string[] = [];
  const diagnoseTarget = (raw: string): void => {
    const target = raw.trim().replace(/^['"]|['"]$/g, "");
    if (!target) {
      diagnostics.push("shell write destination is missing or cannot be determined");
      return;
    }
    if (target.startsWith("~")) {
      diagnostics.push(`shell write destination is unbounded: ${target}`);
      return;
    }
    if (/[$`*?\[\]]/.test(target)) {
      diagnostics.push(`shell write destination is dynamic and cannot be bounded: ${target}`);
      return;
    }
    const resolved = resolve(cwd, target);
    if (!inside(root, resolved)) diagnostics.push(`shell write destination is outside the capture root: ${target}`);
  };
  for (const match of command.matchAll(/(?:>>|>)\s*(?:["']?)([^"'\s;&|]+)(?:["']?)/g)) diagnoseTarget(match[1] ?? "");
  for (const match of command.matchAll(/\b(?:cd|pushd|Set-Location)\s+([^\s;&|]+)/g)) diagnoseTarget(match[1] ?? "");
  for (const segment of command.split(/[;|&]/)) {
    const words = shellWords(segment);
    const name = words[0];
    if (!name) continue;
    const operands = words.slice(1).filter((word) => !word.startsWith("-"));
    if (name === "cp") {
      const destination = operands.at(-1);
      if (destination) diagnoseTarget(destination);
      else diagnostics.push("cp destination is missing or cannot be determined");
    } else if (name === "mv") {
      for (const operand of operands) diagnoseTarget(operand);
    } else if (name === "rm" || name === "mkdir" || name === "touch" || name === "tee") {
      for (const operand of operands) diagnoseTarget(operand);
    } else if (name === "sed" && /(?:^|\s)-i(?:\s|$)/.test(segment)) {
      const scriptIndex = words.findIndex((word, index) => index > 0 && !word.startsWith("-"));
      for (const operand of words.slice(scriptIndex + 1)) diagnoseTarget(operand);
    } else if (name === "Set-Content" || name === "Add-Content") {
      const pathIndexes = words.flatMap((word, index) => word === "-Path" || word === "-LiteralPath" ? [index + 1] : []);
      const targets = pathIndexes.length > 0 ? pathIndexes.map((index) => words[index] ?? "") : operands;
      for (const target of targets) diagnoseTarget(target);
    }
  }
  if (/(?:\beval\b|\bexec\b|\bsource\b|\$\(|`)/.test(command) && /(?:>>|>|\b(?:rm|mv|cp|mkdir|touch|tee)\b)/.test(command)) {
    diagnostics.push("shell command uses dynamic execution near a write and outside edits cannot be ruled out");
  }
  return diagnostics;
}

async function resolveRoot(io: CaptureIO, cwd: string, environment: string): Promise<{ root: string; nonGit: boolean }> {
  const root = await io.gitRoot(cwd, environment);
  if (root === undefined) return { root: cwd, nonGit: true };
  if (!isAbsoluteNormalized(root)) throw new TypeError(`capture returned an invalid root: ${root}`);
  return { root, nonGit: false };
}

async function snapshotDetailed(io: CaptureIO, root: string, environment: string): Promise<DetailedSnapshot> {
  const detailed = (io as DetailedCaptureIO).snapshotDetailed;
  if (typeof detailed === "function") return detailed.call(io, root, environment);
  return { files: await io.snapshot(root, environment), modes: new Map(), targets: new Map(), diagnostics: [], nonGit: false };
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
  if (!COMPATIBLE_RUN_ID_PATTERN.test(input.runId)) throw new TypeError("invalid worker run id");
  if (!isAbsoluteNormalized(input.cwd)) throw new TypeError("worker capture cwd must be absolute and normalized");
  const io = input.io ?? createCaptureIO(input.environment);
  const { root, nonGit } = await resolveRoot(io, input.cwd, input.environment);
  const snapshot = await snapshotDetailed(io, root, input.environment);
  const filtered = filterSnapshot(input.runDir, root, snapshot);
  filtered.nonGit = nonGit;
  await writeSnapshot(input.runDir, "baseline", root, filtered);
}

function baselineRoot(runDir: string, cwd: string): { root: string; nonGit: boolean } | undefined {
  const state = readWorkerBaselineState(runDir);
  if (!state.present) return undefined;
  if (state.error) throw new Error(state.error);
  if (state.root === undefined) return { root: cwd, nonGit: state.nonGit ?? true };
  if (!inside(state.root, cwd) && state.root !== cwd) {
    throw new Error(`baseline root does not contain worker cwd: ${state.root}`);
  }
  return { root: state.root, nonGit: state.nonGit ?? false };
}


export async function writeWorkerBaselineError(input: {
  runDir: string;
  runId: string;
  cwd: string;
  error: unknown;
}): Promise<void> {
  if (!isAbsoluteNormalized(input.runDir)) throw new TypeError("worker capture runDir must be absolute and normalized");
  if (!COMPATIBLE_RUN_ID_PATTERN.test(input.runId)) throw new TypeError("invalid worker run id");
  if (!isAbsoluteNormalized(input.cwd)) throw new TypeError("worker capture cwd must be absolute and normalized");
  const snapshot = emptySnapshot();
  const message = input.error instanceof Error ? input.error.message : String(input.error);
  snapshot.diagnostics.push(`worker baseline capture failed: ${message}`);
  snapshot.captureError = message;
  snapshot.nonGit = true;
  await writeSnapshot(input.runDir, "baseline", undefined, snapshot);
}

export function registerWorkerDiffHooks(
  api: WorkerDiffHookAPI,
  env: NodeJS.ProcessEnv,
  options: { io?: CaptureIO; pendingWatchIds?: () => string[] } = {},
): WorkerDiffCaptureHandle | undefined {
  const runDir = env.PI_SUBAGENT_RUN_DIR;
  const runId = env.PI_SUBAGENT_RUN_ID;
  if (
    env.PI_SUBAGENT_AGENT !== "worker" ||
    !runDir ||
    !runId ||
    !COMPATIBLE_RUN_ID_PATTERN.test(runId) ||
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

  let currentWriter = writer;
  let closed = false;
  const handle: WorkerDiffCaptureHandle = {
    get writerId() {
      return currentWriter.writerId;
    },
    startTool(event) {
      currentWriter.startTool(event);
    },
    beforeTool(event, snapshotId) {
      currentWriter.beforeTool(event, snapshotId);
    },
    afterTool(event, snapshotId) {
      currentWriter.afterTool(event, snapshotId);
    },
    endTool(event) {
      currentWriter.endTool(event);
    },
    boundary(kind) {
      currentWriter.boundary(kind);
    },
    close() {
      if (closed) return;
      try {
        currentWriter.close();
      } finally {
        closed = true;
      }
    },
    reopen() {
      if (!closed) {
        try {
          currentWriter.close();
        } finally {
          closed = true;
        }
      }
      currentWriter = openWorkerJournal({ runDir, runId });
      closed = false;
    },
  };

  const environment = env.PI_REMOTE_ENV ?? LOCAL_ENV;
  const io = options.io ?? createCaptureIO(environment);
  const pendingWatchIds = options.pendingWatchIds ?? pendingWatchIdsImport;
  const captureCwd = (): string => {
    try {
      const meta = JSON.parse(readFileSync(join(runDir, "meta.json"), "utf8")) as { cwd?: unknown };
      if (typeof meta.cwd === "string" && isAbsoluteNormalized(meta.cwd)) return meta.cwd;
    } catch {
      // Legacy records without a readable meta.json use the process cwd.
    }
    return process.cwd();
  };
  let rootPromise: Promise<string> | undefined;
  let nonGit = false;
  const root = (): Promise<string> => {
    if (!rootPromise) {
      rootPromise = (async () => {
        const cwd = captureCwd();
        const baseline = baselineRoot(runDir, cwd);
        if (baseline) {
          nonGit = baseline.nonGit;
          return baseline.root;
        }
        const resolved = await io.gitRoot(cwd, environment);
        if (resolved === undefined) {
          nonGit = true;
          return cwd;
        }
        if (!isAbsoluteNormalized(resolved)) throw new TypeError(`capture returned an invalid root: ${resolved}`);
        return resolved;
      })();
      rootPromise.catch(() => {
        rootPromise = undefined;
      });
    }
    return rootPromise;
  };
  let counter = 0;
  const pending = new Set<string>();
  const pendingStarts = new Map<string, WorkerToolStartEvent>();
  const isMutating = (event: WorkerToolStartEvent): boolean => MUTATING_TOOLS.has(event.toolName);
  const isHalt = (event: WorkerToolStartEvent): boolean => event.toolName === "on_halt";

  const takeSnapshot = async (kind: "before" | "after", event?: WorkerToolStartEvent): Promise<string | undefined> => {
    const snapshotId = `${handle.writerId}-tool-${++counter}-${kind}`;
    try {
      const resolvedRoot = await root();
      const commandDiagnostics = event
        ? nonGit
          ? classifyNonGitCommand(event.toolName, event.input, captureCwd(), resolvedRoot)
          : diagnoseCapturePath(event.toolName, event.input, captureCwd(), resolvedRoot)
        : [];
      const snapshot = filterSnapshot(runDir, resolvedRoot, await snapshotDetailed(io, resolvedRoot, environment));
      snapshot.nonGit = nonGit;
      snapshot.diagnostics.push(...commandDiagnostics);
      await writeSnapshot(runDir, snapshotId, resolvedRoot, snapshot);
      return snapshotId;
    } catch (error) {
      try {
        const fallback = emptySnapshot();
        fallback.diagnostics.push(`worker capture failed: ${error instanceof Error ? error.message : String(error)}`);
        await writeSnapshot(runDir, snapshotId, captureCwd(), fallback);
        return snapshotId;
      } catch {
        return undefined;
      }
    }
  };

  const pendingHalt = new Map<string, { start: WorkerToolStartEvent; end?: WorkerToolEndEvent }>();
  const flushOnHalt = async (): Promise<void> => {
    if (pendingWatchIds().length > 0) return;
    for (const [callId, pendingCall] of [...pendingHalt]) {
      if (!pendingCall.end) continue;
      const snapshotId = await takeSnapshot("after", pendingCall.start);
      if (!snapshotId) continue;
      try {
        handle.afterTool(pendingCall.start, snapshotId);
        handle.endTool(pendingCall.end);
        pendingHalt.delete(callId);
        pending.delete(callId);
        pendingStarts.delete(callId);
      } catch {
        // Leave the call open so finalization marks it incomplete.
      }
    }
  };

  api.on("tool_execution_start", (event) => {
    if (!isMutating(event)) return;
    pending.add(event.toolCallId);
    pendingStarts.set(event.toolCallId, event);
    if (isHalt(event)) pendingHalt.set(event.toolCallId, { start: event });
    try {
      handle.startTool(event);
    } catch {
      // A closed writer must never break tool execution.
    }
  });

  api.on("tool_call", async (event) => {
    if (!isMutating(event)) return;
    if (!isHalt(event)) await flushOnHalt();
    pending.add(event.toolCallId);
    if ("toolName" in event) pendingStarts.set(event.toolCallId, event as WorkerToolStartEvent);
    const snapshotId = await takeSnapshot("before", event as WorkerToolStartEvent);
    if (snapshotId) {
      try {
        handle.beforeTool(event, snapshotId);
      } catch {
        // Snapshot/journal failures are recorded at finalization.
      }
    }
  });

  api.on("tool_result", async (event) => {
    if (!isMutating(event)) return;
    pending.add(event.toolCallId);
    if (isHalt(event)) return;
    const snapshotId = await takeSnapshot("after", pendingStarts.get(event.toolCallId));
    if (snapshotId) {
      try {
        handle.afterTool(event, snapshotId);
      } catch {
        // Snapshot/journal failures are recorded at finalization.
      }
    }
  });

  api.on("tool_execution_end", (event: WorkerToolEndEvent) => {
    const pendingCall = pendingHalt.get(event.toolCallId);
    if (pendingCall) {
      pendingCall.end = event;
      return;
    }
    if (!pending.delete(event.toolCallId)) return;
    pendingStarts.delete(event.toolCallId);
    try {
      handle.endTool(event);
    } catch {
      // Closure is best-effort; finalization marks missing closures incomplete.
    }
  });

  api.on("agent_end", async () => {
    await flushOnHalt();
    try {
      handle.boundary("turn_boundary");
    } catch {
      // Turn boundaries are diagnostic only.
    }
  });
  api.on("session_shutdown", () => {
    // Finalization owns writer_end so the sidecar order stays in child-done.
  });

  return handle;
}
