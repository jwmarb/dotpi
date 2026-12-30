import { lstatSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { RUN_ID_PATTERN } from "../lib/run-identity.js";
import { isSessionId } from "../lib/session-identity.js";
import {
  isRealDirectory,
  listRunCandidates,
  MAX_ANCESTRY,
  metaPath,
  type RunRecord,
  workerDiffBundlePath,
  workerDiffManifestPath,
} from "./rundir.js";
import { readWorkerDiffBundle } from "./worker-diff.js";
import { readWorkerJournal } from "./worker-journal.js";
import { renderWorkerDiffEnvelope } from "./worker-artifacts.js";
import type {
  AuthorizedWorkerBundle,
  WorkerDiffManifest,
  WorkerRunAuthorization,
} from "./worker-artifacts.js";

const SHA256_PATTERN = /^[a-f0-9]{64}$/;

function isAbsoluteNormalized(path: string): boolean {
  return isAbsolute(path) && resolve(path) === path;
}

function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel.length > 0 && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function authorizedForCaller(
  rec: RunRecord,
  input: {
    callerRootSessionId: string;
    callerRunId?: string;
    records: Map<string, RunRecord>;
  },
): boolean {
  if (rec.rootSessionId === input.callerRootSessionId) return true;
  if (rec.rootSessionId !== undefined) return false;
  if (!input.callerRunId || !RUN_ID_PATTERN.test(input.callerRunId)) return false;

  let current = rec;
  const seen = new Set<string>();
  for (let depth = 0; depth < MAX_ANCESTRY; depth++) {
    const parentId = current.parentRunId;
    if (typeof parentId !== "string" || !RUN_ID_PATTERN.test(parentId) || seen.has(parentId)) return false;
    seen.add(parentId);
    const parent = input.records.get(parentId);
    if (parentId === input.callerRunId) {
      return !!parent && parent.rootSessionId === input.callerRootSessionId;
    }
    if (!parent) return false;
    if (parent.rootSessionId !== undefined && parent.rootSessionId !== input.callerRootSessionId) return false;
    current = parent;
  }
  return false;
}

function validateManifestAndBundle(
  runDir: string,
  runId: string,
  rec: RunRecord,
): { ok: true; manifest: WorkerDiffManifest; diff: Buffer } | { ok: false; error: string } {
  if (!isRealDirectory(runDir)) return { ok: false, error: `worker diff run directory is not a real directory: ${runId}` };
  if (!isRegularFile(metaPath(runDir))) return { ok: false, error: `worker diff meta.json is missing or not a regular file: ${runId}` };
  const manifestPath = workerDiffManifestPath(runDir);
  const bundlePath = workerDiffBundlePath(runDir);
  if (!isRealDirectory(dirname(manifestPath))) return { ok: false, error: `worker diff artifact directory is missing or not a real directory: ${runId}` };
  if (!isRegularFile(manifestPath)) return { ok: false, error: `worker diff manifest is missing or not a regular file: ${runId}` };
  if (!isRegularFile(bundlePath)) return { ok: false, error: `worker diff bundle is missing or not a regular file: ${runId}` };

  let bundle: { manifest: WorkerDiffManifest; diff: Buffer };
  try {
    bundle = readWorkerDiffBundle(runDir);
  } catch (error) {
    return { ok: false, error: `worker diff bundle is incomplete or invalid: ${error instanceof Error ? error.message : String(error)}` };
  }
  const { manifest, diff } = bundle;

  if (manifest.runId !== runId) return { ok: false, error: `worker diff manifest run id does not match ${runId}` };
  if (typeof rec.task !== "string" || manifest.task !== rec.task) return { ok: false, error: `worker diff manifest task does not match run ${runId}` };
  if (typeof rec.cwd !== "string" || !isAbsoluteNormalized(rec.cwd) || manifest.cwd !== rec.cwd) {
    return { ok: false, error: `worker diff manifest cwd does not match run ${runId}` };
  }
  const expectedEnvironment = typeof rec.environment === "string" && rec.environment.length > 0 ? rec.environment : "local";
  if (manifest.environment !== expectedEnvironment) return { ok: false, error: `worker diff manifest environment does not match run ${runId}` };
  if (typeof manifest.workspaceRoot !== "string" || !isAbsoluteNormalized(manifest.workspaceRoot)) {
    return { ok: false, error: `worker diff manifest workspaceRoot is invalid for run ${runId}` };
  }
  if (!within(manifest.workspaceRoot, rec.cwd) && manifest.workspaceRoot !== rec.cwd) {
    return { ok: false, error: `worker diff workspaceRoot does not contain cwd for run ${runId}` };
  }
  if (typeof manifest.fileErrors !== "object" || manifest.fileErrors === null || Array.isArray(manifest.fileErrors) ||
      Object.keys(manifest.fileErrors).length > 0) {
    return { ok: false, error: `worker diff manifest has per-file errors for run ${runId}` };
  }
  if (!isStringArray(manifest.files) || !isStringArray(manifest.ambiguous) || !isStringArray(manifest.diagnostics)) {
    return { ok: false, error: `worker diff manifest arrays are invalid for run ${runId}` };
  }
  if (typeof manifest.bundleSha256 !== "string" || !SHA256_PATTERN.test(manifest.bundleSha256) ||
      typeof manifest.bundleBytes !== "number" || manifest.bundleBytes !== diff.length) {
    return { ok: false, error: `worker diff manifest bundle integrity fields are invalid for run ${runId}` };
  }

  const seenFiles = new Set<string>();
  const controlDir = join(runDir, "worker-diff");
  for (const file of manifest.files) {
    if (typeof file !== "string" || !isAbsoluteNormalized(file)) {
      return { ok: false, error: `worker diff path is not absolute and normalized for run ${runId}` };
    }
    if (seenFiles.has(file)) return { ok: false, error: `worker diff path is duplicated for run ${runId}` };
    seenFiles.add(file);
    if (!within(manifest.workspaceRoot, file)) {
      return { ok: false, error: `worker diff path is outside the declared workspace for run ${runId}: ${file}` };
    }
    const rel = relative(manifest.workspaceRoot, file);
    if (rel.split(sep)[0] === ".git") {
      return { ok: false, error: `worker diff path includes .git metadata for run ${runId}: ${file}` };
    }
    if (file === controlDir || file.startsWith(`${controlDir}${sep}`)) {
      return { ok: false, error: `worker diff path includes the run control directory for run ${runId}: ${file}` };
    }
  }

  let journal;
  try {
    journal = readWorkerJournal(runDir);
  } catch (error) {
    return { ok: false, error: `worker diff journal is unreadable for run ${runId}: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (journal.fingerprint !== manifest.journalFingerprint) {
    return { ok: false, error: `worker diff journal fingerprint does not match the manifest for run ${runId}` };
  }

  return { ok: true, manifest, diff };
}

export function authorizeWorkerRunIds(input: {
  agent: string;
  workerRunIds?: readonly string[];
  callerRootSessionId: string;
  callerRunId?: string;
  runDirBases: readonly string[];
}): WorkerRunAuthorization {
  if (input.workerRunIds === undefined) return { ok: true, mode: "legacy" };
  if (input.agent !== "reviewer") {
    return { ok: false, error: 'workerRunIds is valid only for agent "reviewer"' };
  }
  if (!isSessionId(input.callerRootSessionId)) {
    return { ok: false, error: "missing or invalid caller root session id" };
  }
  if (input.callerRunId !== undefined && (typeof input.callerRunId !== "string" || !RUN_ID_PATTERN.test(input.callerRunId))) {
    return { ok: false, error: "invalid caller run id" };
  }
  if (!Array.isArray(input.workerRunIds) || input.workerRunIds.length === 0) {
    return { ok: false, error: "workerRunIds must be a non-empty array" };
  }
  const ids = input.workerRunIds as readonly unknown[];
  const seen = new Set<string>();
  for (const value of ids) {
    if (typeof value !== "string" || !RUN_ID_PATTERN.test(value)) {
      return { ok: false, error: `invalid worker run id: ${String(value)}` };
    }
    if (seen.has(value)) return { ok: false, error: `duplicate worker run id: ${value}` };
    seen.add(value);
  }

  let candidates: { rec: RunRecord; dir: string }[];
  try {
    candidates = listRunCandidates(input.runDirBases, { includeLaunchMarkers: false });
  } catch (error) {
    return { ok: false, error: `could not enumerate run directories: ${error instanceof Error ? error.message : String(error)}` };
  }
  const byId = new Map(candidates.map((entry) => [entry.rec.runId, entry]));
  const records = new Map(candidates.map((entry) => [entry.rec.runId, entry.rec]));
  const bundles: AuthorizedWorkerBundle[] = [];
  for (const runId of ids as string[]) {
    const entry = byId.get(runId);
    if (!entry) return { ok: false, error: `worker run ${runId} was not found or has no readable record` };
    if (!isRealDirectory(entry.dir)) return { ok: false, error: `worker run ${runId} directory is not a real directory` };
    if (!isRegularFile(metaPath(entry.dir))) return { ok: false, error: `worker run ${runId} meta.json is missing or not a regular file` };
    const rec = entry.rec;
    if (rec.agent !== "worker") return { ok: false, error: `run ${runId} is not a worker run` };
    if (rec.status !== "done") return { ok: false, error: `worker run ${runId} is not done` };
    if (!authorizedForCaller(rec, {
      callerRootSessionId: input.callerRootSessionId,
      ...(input.callerRunId === undefined ? {} : { callerRunId: input.callerRunId }),
      records,
    })) {
      return { ok: false, error: `worker run ${runId} is not authorized for this caller` };
    }
    const validated = validateManifestAndBundle(entry.dir, runId, rec);
    if (!validated.ok) return validated;
    bundles.push({ runId, manifest: validated.manifest, diff: validated.diff });
  }
  return { ok: true, mode: "bundles", bundles };
}

export function renderReviewerTask(input: {
  task: string;
  reviewerRunId: string;
  bundles: readonly AuthorizedWorkerBundle[];
}): Buffer {
  if (!RUN_ID_PATTERN.test(input.reviewerRunId)) throw new TypeError("invalid reviewer run id");
  if (typeof input.task !== "string") throw new TypeError("reviewer task must be a string");
  if (!Array.isArray(input.bundles)) throw new TypeError("reviewer bundles must be an array");

  const marker = `worker-reviewer-task:${input.reviewerRunId}`;
  const chunks: Buffer[] = [Buffer.from(input.task, "utf8")];
  for (const bundle of input.bundles) {
    if (!bundle || typeof bundle.runId !== "string" || !RUN_ID_PATTERN.test(bundle.runId) || !bundle.manifest) {
      throw new TypeError("invalid authorized worker bundle");
    }
    const manifest = bundle.manifest;
    if (manifest.runId !== bundle.runId) throw new TypeError("worker bundle run id does not match its manifest");
    const sha256 = manifest.bundleSha256;
    if (typeof sha256 !== "string" || !SHA256_PATTERN.test(sha256)) {
      throw new TypeError("worker bundle manifest is missing a valid bundle hash");
    }
    chunks.push(Buffer.from("\n\n", "utf8"));
    chunks.push(
      renderWorkerDiffEnvelope({
        runId: bundle.runId,
        diff: bundle.diff,
        sha256,
        metadata: {
          runId: bundle.runId,
          reviewerRunId: input.reviewerRunId,
          marker,
          task: manifest.task,
          workspaceRoot: manifest.workspaceRoot,
          cwd: manifest.cwd,
          environment: manifest.environment,
          files: manifest.files,
          ambiguous: manifest.ambiguous,
          diagnostics: manifest.diagnostics,
          bundleSha256: manifest.bundleSha256,
          bundleBytes: manifest.bundleBytes,
          journalFingerprint: manifest.journalFingerprint,
        },
      }),
    );
  }
  return Buffer.concat(chunks);
}

/** The largest rendered reviewer task sent inline through herdr's prompt path. */
export const MAX_INLINE_REVIEWER_TASK_BYTES = 120_000;

/**
 * Sent through the same promptAgent path when the rendered task is too large to
 * inline: the complete task was already written to reviewerTaskPath and the
 * system prompt. The pointer is the only new text the child receives.
 */
export const REVIEWER_SYSTEM_PROMPT_POINTER =
  "The complete reviewer task (including every worker diff bundle) is in this child's system prompt; continue with it now. Do not ask for it to be repeated.";

export type ReviewerDeliveryPlan =
  | { mode: "inline"; task: string }
  | { mode: "system-prompt"; task: string; systemPromptAppend: Buffer };

/**
 * Splits a rendered reviewer task by its UTF-8 byte length. The guard counts
 * bytes, not JavaScript characters, because herdr's prompt path can reject
 * oversized text; conversion to a string happens only after the guard, so the
 * complete multibyte content is preserved. Above the limit the original Buffer
 * is returned unchanged for byte-exact system-prompt delivery.
 */
export function planReviewerDelivery(input: { renderedTask: Buffer }): ReviewerDeliveryPlan {
  if (!Buffer.isBuffer(input.renderedTask)) throw new TypeError("rendered reviewer task must be a Buffer");
  if (input.renderedTask.byteLength <= MAX_INLINE_REVIEWER_TASK_BYTES) {
    return { mode: "inline", task: input.renderedTask.toString("utf8") };
  }
  return {
    mode: "system-prompt",
    task: REVIEWER_SYSTEM_PROMPT_POINTER,
    systemPromptAppend: input.renderedTask,
  };
}
