import { createHash } from "node:crypto";

import { COMPATIBLE_RUN_ID_PATTERN } from "../lib/run-identity.js";

export interface WorkerToolStartEvent {
  toolCallId: string;
  toolName: string;
  input?: Record<string, unknown>;
  parentToolCallId?: string;
}

export interface WorkerToolEndEvent {
  toolCallId: string;
  isError: boolean;
  durationMs?: number;
}

export interface WorkerJournalRecord {
  v: 1;
  runId: string;
  writerId: string;
  seq: number;
  kind:
    | "tool_start"
    | "tool_before"
    | "tool_after"
    | "tool_end"
    | "turn_boundary"
    | "writer_end"
    | "takeover";
  callId?: string;
  parentCallId?: string;
  toolName?: string;
  sourceOrdinal?: number;
  snapshotId?: string;
  inputHash?: string;
  status?: "executed" | "not_executed" | "abandoned" | "orphan_crashed";
  isError?: boolean;
  durationMs?: number;
  causedBy?: string;
}

export interface WorkerJournalSnapshot {
  records: WorkerJournalRecord[];
  openCalls: Array<{ callId: string; writerId: string; seq: number }>;
  writers: Array<{
    writerId: string;
    state: "open" | "ended" | "crashed";
    lastSeq: number;
  }>;
  tornTails: Array<{ writerId: string; bytes: number }>;
  malformedRecords: number;
  fingerprint: string;
}

export interface WorkerJournalWriter {
  readonly writerId: string;
  startTool(event: WorkerToolStartEvent): void;
  beforeTool(event: WorkerToolStartEvent, snapshotId: string): void;
  afterTool(event: WorkerToolStartEvent, snapshotId: string): void;
  endTool(event: WorkerToolEndEvent): void;
  boundary(kind: "turn_boundary" | "writer_end" | "takeover"): void;
  close(): void;
}

export interface WorkerDiffCaptureHandle extends WorkerJournalWriter {
  reopen(): void;
}

export interface WorkerDiffManifest {
  version: 1;
  runId: string;
  task: string;
  workspaceRoot: string;
  cwd: string;
  environment: string;
  files: string[];
  fileErrors: Record<string, string[]>;
  ambiguous: string[];
  diagnostics: string[];
  status: "complete" | "incomplete";
  journalFingerprint: string;
  bundleSha256?: string;
  bundleBytes?: number;
}

export interface AuthorizedWorkerBundle {
  runId: string;
  manifest: WorkerDiffManifest;
  diff: Buffer;
}

export type WorkerRunAuthorization =
  | { ok: true; mode: "legacy" }
  | { ok: true; mode: "bundles"; bundles: AuthorizedWorkerBundle[] }
  | { ok: false; error: string };

export interface CaptureIO {
  gitRoot(cwd: string, host?: string): Promise<string | undefined>;
  snapshot(root: string, host?: string): Promise<Map<string, Buffer>>;
}

export interface WorkerDiffHookAPI {
  on(
    event: "tool_execution_start",
    handler: (event: WorkerToolStartEvent) => void,
  ): void;
  on(
    event: "tool_call",
    handler: (event: WorkerToolStartEvent) => Promise<void>,
  ): void;
  on(
    event: "tool_result",
    handler: (event: WorkerToolStartEvent & { isError?: boolean }) => Promise<void>,
  ): void;
  on(
    event: "tool_execution_end",
    handler: (event: WorkerToolEndEvent) => void,
  ): void;
  on(event: "agent_end" | "session_shutdown", handler: () => void | Promise<void>): void;
}

const SHA256_PATTERN = /^[a-f0-9]{64}$/;

/**
 * Frame a diff without changing a single byte. The delimiter nonce is selected
 * against the complete payload, so delimiter-like diff content remains data.
 */
export function renderWorkerDiffEnvelope(input: {
  runId: string;
  diff: Buffer;
  sha256: string;
  metadata?: Record<string, unknown>;
}): Buffer {
  if (!COMPATIBLE_RUN_ID_PATTERN.test(input.runId)) throw new TypeError("invalid worker run id");
  if (!SHA256_PATTERN.test(input.sha256)) throw new TypeError("invalid worker diff sha256");
  if (!Buffer.isBuffer(input.diff)) throw new TypeError("worker diff must be a Buffer");
  const actualSha256 = createHash("sha256").update(input.diff).digest("hex");
  if (actualSha256 !== input.sha256) throw new TypeError("worker diff sha256 does not match diff bytes");

  let metadataBytes: Buffer;
  try {
    metadataBytes = Buffer.from(JSON.stringify(input.metadata ?? {}), "utf8");
  } catch (error) {
    throw new TypeError(`could not serialize worker diff metadata: ${String(error)}`);
  }
  const payload = Buffer.concat([input.diff, Buffer.from("\n", "utf8"), metadataBytes]);

  for (let nonce = 0; ; nonce++) {
    const suffix = "_".repeat(nonce);
    const begin = `--- WORKER DIFF DATA BEGIN ${input.runId} ${input.sha256}${suffix} ---`;
    const end = `--- WORKER DIFF DATA END ${input.runId} ${input.sha256}${suffix} ---`;
    const beginBytes = Buffer.from(begin, "utf8");
    const endBytes = Buffer.from(end, "utf8");
    if (payload.includes(beginBytes) || payload.includes(endBytes)) continue;
    return Buffer.concat([beginBytes, Buffer.from("\n", "utf8"), payload, Buffer.from("\n", "utf8"), endBytes]);
  }
}
