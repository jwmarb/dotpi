import { createHash, randomBytes } from "node:crypto";
import { TextDecoder } from "node:util";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { COMPATIBLE_RUN_ID_PATTERN } from "../lib/run-identity.js";
import {
  assertRealDirectoryChain,
  ensureRealDirectoryChain,
  readRealFile,
  workerDiffJournalDir,
  workerDiffJournalSegmentPath,
  workerDiffSnapshotDir,
} from "./rundir.js";
import type {
  WorkerJournalRecord,
  WorkerJournalSnapshot,
  WorkerJournalWriter,
  WorkerToolEndEvent,
  WorkerToolStartEvent,
} from "./worker-artifacts.js";

const KINDS = new Set<WorkerJournalRecord["kind"]>([
  "tool_start",
  "tool_before",
  "tool_after",
  "tool_end",
  "turn_boundary",
  "writer_end",
  "takeover",
]);

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value ?? {})).digest("hex");
}

const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;

function validRecord(value: unknown): value is WorkerJournalRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Partial<WorkerJournalRecord>;
  if (!(
    record.v === 1 &&
    typeof record.runId === "string" && COMPATIBLE_RUN_ID_PATTERN.test(record.runId) &&
    typeof record.writerId === "string" && /^[a-f0-9]{32,128}$/.test(record.writerId) &&
    Number.isInteger(record.seq) && (record.seq ?? 0) > 0 &&
    typeof record.kind === "string" && KINDS.has(record.kind)
  )) return false;
  if (record.kind.startsWith("tool_") && (typeof record.callId !== "string" || record.callId.length === 0 || CONTROL_PATTERN.test(record.callId))) return false;
  if (typeof record.snapshotId === "string" && CONTROL_PATTERN.test(record.snapshotId)) return false;
  if (typeof record.inputHash === "string" && CONTROL_PATTERN.test(record.inputHash)) return false;
  if ((record.kind === "tool_before" || record.kind === "tool_after") && typeof record.snapshotId !== "string") return false;
  if (record.kind === "tool_end" && !["executed", "not_executed", "abandoned", "orphan_crashed"].includes(record.status ?? "")) return false;
  if (record.kind === "takeover" && record.causedBy !== undefined && (typeof record.causedBy !== "string" || !/^[a-f0-9]{32,128}$/.test(record.causedBy))) return false;
  return true;
}

class JournalWriter implements WorkerJournalWriter {
  readonly writerId: string;
  private readonly runDir: string;
  private readonly runId: string;
  private readonly fd: number;
  private sequence = 0;
  private closed = false;

  constructor(runDir: string, runId: string, writerId: string, priorWriters: readonly string[]) {
    this.runDir = runDir;
    this.runId = runId;
    this.writerId = writerId;
    const journalDir = workerDiffJournalDir(runDir);
    ensureRealDirectoryChain(journalDir, runDir);
    const segmentPath = workerDiffJournalSegmentPath(runDir, writerId);
    this.fd = openSync(segmentPath, "wx");
    try {
      for (const priorWriter of priorWriters) this.append("takeover", { causedBy: priorWriter });
    } catch (error) {
      try { closeSync(this.fd); } catch { /* best effort */ }
      try { rmSync(segmentPath, { force: true }); } catch { /* best effort */ }
      throw error;
    }
  }

  private append(kind: WorkerJournalRecord["kind"], fields: Partial<WorkerJournalRecord>): void {
    if (this.closed) throw new Error("worker journal is closed");
    const record: WorkerJournalRecord = {
      v: 1,
      runId: this.runId,
      writerId: this.writerId,
      seq: ++this.sequence,
      kind,
      ...fields,
    };
    const bytes = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
    let offset = 0;
    while (offset < bytes.length) {
      offset += writeSync(this.fd, bytes, offset, bytes.length - offset, null);
    }
    fsyncSync(this.fd);
  }

  private callFields(event: WorkerToolStartEvent): Partial<WorkerJournalRecord> {
    if (!event.toolCallId) throw new TypeError("toolCallId is required");
    return {
      callId: event.toolCallId,
      parentCallId: event.parentToolCallId,
      toolName: event.toolName,
      sourceOrdinal: this.sequence + 1,
      inputHash: hash(event.input),
    };
  }

  startTool(event: WorkerToolStartEvent): void {
    this.append("tool_start", this.callFields(event));
  }

  beforeTool(event: WorkerToolStartEvent, snapshotId: string): void {
    workerDiffSnapshotDir(this.runDir, snapshotId);
    this.append("tool_before", { ...this.callFields(event), snapshotId });
  }

  afterTool(event: WorkerToolStartEvent, snapshotId: string): void {
    workerDiffSnapshotDir(this.runDir, snapshotId);
    this.append("tool_after", { ...this.callFields(event), snapshotId });
  }

  endTool(event: WorkerToolEndEvent): void {
    if (!event.toolCallId) throw new TypeError("toolCallId is required");
    this.append("tool_end", {
      callId: event.toolCallId,
      status: event.durationMs === undefined ? "not_executed" : "executed",
      isError: event.isError,
      durationMs: event.durationMs,
    });
  }

  boundary(kind: "turn_boundary" | "writer_end" | "takeover"): void {
    this.append(kind, {});
  }

  close(): void {
    if (this.closed) return;
    try {
      this.boundary("writer_end");
    } finally {
      this.closed = true;
      closeSync(this.fd);
    }
  }
}

export interface WorkerJournalCallGroup {
  key: string;
  callId: string;
  writerId: string;
  start?: WorkerJournalRecord;
  records: WorkerJournalRecord[];
}

/** Group tool records by writer and call instance, never by callId alone. */
export function groupWorkerJournalCalls(records: readonly WorkerJournalRecord[]): WorkerJournalCallGroup[] {
  const groups: WorkerJournalCallGroup[] = [];
  const open = new Map<string, WorkerJournalCallGroup>();
  for (const record of records) {
    if (record.kind === "turn_boundary" || record.kind === "writer_end") {
      for (const [key, group] of [...open]) {
        if (group.writerId === record.writerId) open.delete(key);
      }
      continue;
    }
    if (record.kind === "takeover" || !record.callId) continue;
    const openKey = `${record.writerId}\u0000${record.callId}`;
    if (record.kind === "tool_start") {
      if (open.has(openKey)) throw new Error(`duplicate tool_start for ${record.writerId}/${record.callId}`);
      const group: WorkerJournalCallGroup = {
        key: `${openKey}\u0000${record.seq}`,
        callId: record.callId,
        writerId: record.writerId,
        start: record,
        records: [record],
      };
      groups.push(group);
      open.set(openKey, group);
      continue;
    }
    const group = open.get(openKey);
    if (!group) throw new Error(`tool record without an open tool_start for ${record.writerId}/${record.callId}`);
    group.records.push(record);
    if (record.kind === "tool_end") open.delete(openKey);
  }
  return groups;
}

function emptySnapshot(): WorkerJournalSnapshot {
  const records: WorkerJournalRecord[] = [];
  const writers: WorkerJournalSnapshot["writers"] = [];
  const tornTails: WorkerJournalSnapshot["tornTails"] = [];
  return {
    records,
    openCalls: [],
    writers,
    tornTails,
    malformedRecords: 0,
    fingerprint: createHash("sha256").update(JSON.stringify({ records, writers, tornTails, malformedRecords: 0 })).digest("hex"),
  };
}

function orderCausalRecords(records: readonly WorkerJournalRecord[]): WorkerJournalRecord[] {
  const byWriter = new Map<string, WorkerJournalRecord[]>();
  for (const record of records) {
    const group = byWriter.get(record.writerId) ?? [];
    group.push(record);
    byWriter.set(record.writerId, group);
  }
  const edges = new Map<string, Set<string>>();
  for (const record of records) {
    if (record.kind !== "takeover" || typeof record.causedBy !== "string" || !byWriter.has(record.causedBy)) continue;
    const prior = edges.get(record.causedBy) ?? new Set<string>();
    prior.add(record.writerId);
    edges.set(record.causedBy, prior);
  }
  const indegree = new Map<string, number>();
  for (const writerId of byWriter.keys()) indegree.set(writerId, 0);
  for (const [prior, successors] of edges) {
    for (const successor of successors) indegree.set(successor, (indegree.get(successor) ?? 0) + 1);
  }
  const ready = [...byWriter.keys()].filter((writerId) => indegree.get(writerId) === 0).sort();
  const ordered: string[] = [];
  while (ready.length > 0) {
    const writerId = ready.shift()!;
    ordered.push(writerId);
    for (const successor of edges.get(writerId) ?? []) {
      const next = (indegree.get(successor) ?? 0) - 1;
      indegree.set(successor, next);
      if (next === 0) {
        ready.push(successor);
        ready.sort();
      }
    }
  }
  if (ordered.length !== byWriter.size) throw new Error("worker journal takeover graph contains a cycle");
  const merged: WorkerJournalRecord[] = [];
  for (const writerId of ordered) {
    const group = byWriter.get(writerId)!;
    group.sort((a, b) => a.seq - b.seq);
    for (let index = 0; index < group.length; index++) {
      if (group[index]!.seq !== index + 1) throw new Error(`worker journal sequence gap for ${writerId}`);
    }
    const ended = group.find((record) => record.kind === "writer_end");
    if (ended && group.some((record) => record.seq > ended.seq)) {
      throw new Error(`worker journal has records after writer_end for ${writerId}`);
    }
    merged.push(...group);
  }
  return merged;
}

function readJournalInternal(runDir: string, expectedRunId?: string): WorkerJournalSnapshot {
  const journalDir = workerDiffJournalDir(runDir);
  let journalStat;
  try {
    journalStat = lstatSync(journalDir);
  } catch {
    return emptySnapshot();
  }
  if (journalStat.isSymbolicLink() || !journalStat.isDirectory()) {
    throw new Error(`worker journal path is not a real directory: ${journalDir}`);
  }
  assertRealDirectoryChain(journalDir, runDir);
  const records: WorkerJournalRecord[] = [];
  const tornTails: WorkerJournalSnapshot["tornTails"] = [];
  let malformedRecords = 0;
  let journalRunId: string | undefined;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (const name of readdirSync(journalDir).filter((name) => name.endsWith(".jsonl")).sort()) {
    const writerId = name.slice(0, -".jsonl".length);
    const segmentPath = join(journalDir, name);
    const segmentStat = lstatSync(segmentPath);
    if (segmentStat.isSymbolicLink() || !segmentStat.isFile()) {
      throw new Error(`worker journal segment is not a regular file: ${segmentPath}`);
    }
    const bytes = readRealFile(segmentPath, runDir);
    const lastNewline = bytes.lastIndexOf(0x0a);
    const complete = lastNewline >= 0 ? bytes.subarray(0, lastNewline + 1) : Buffer.alloc(0);
    const tail = lastNewline >= 0 ? bytes.subarray(lastNewline + 1) : bytes;
    if (tail.length > 0) tornTails.push({ writerId, bytes: tail.length });
    let lineStart = 0;
    for (let index = 0; index < complete.length; index++) {
      if (complete[index] !== 0x0a) continue;
      const line = complete.subarray(lineStart, index);
      lineStart = index + 1;
      if (line.length === 0) continue;
      try {
        const parsed: unknown = JSON.parse(decoder.decode(line));
        if (!validRecord(parsed)) {
          malformedRecords++;
          continue;
        }
        if (parsed.writerId !== writerId) throw new Error(`worker journal segment writer mismatch: ${segmentPath}`);
        if (expectedRunId !== undefined && parsed.runId !== expectedRunId) {
          throw new Error(`worker journal run mismatch for ${runDir}`);
        }
        if (journalRunId !== undefined && parsed.runId !== journalRunId) {
          throw new Error(`worker journal contains mixed run ids for ${runDir}`);
        }
        journalRunId = parsed.runId;
        records.push(parsed);
      } catch (error) {
        if (error instanceof SyntaxError) {
          malformedRecords++;
        } else {
          throw error;
        }
      }
    }
  }

  const causalRecords = orderCausalRecords(records);
  const writers = new Map<string, { writerId: string; state: "open" | "ended" | "crashed"; lastSeq: number }>();
  for (const record of causalRecords) {
    const current = writers.get(record.writerId) ?? { writerId: record.writerId, state: "open" as const, lastSeq: 0 };
    current.lastSeq = Math.max(current.lastSeq, record.seq);
    if (record.kind === "writer_end") current.state = "ended";
    writers.set(record.writerId, current);
  }
  for (const takeover of causalRecords.filter((record) => record.kind === "takeover")) {
    if (typeof takeover.causedBy !== "string") continue;
    const prior = writers.get(takeover.causedBy);
    if (prior && prior.state !== "ended") prior.state = "crashed";
  }

  const groups = groupWorkerJournalCalls(causalRecords);
  const openCalls: WorkerJournalSnapshot["openCalls"] = [];
  const synthesized = new Map<WorkerJournalRecord, WorkerJournalRecord>();
  for (const group of groups) {
    if (group.records.some((record) => record.kind === "tool_end")) continue;
    const first = group.records[0]!;
    if (writers.get(group.writerId)?.state === "crashed") {
      const last = group.records[group.records.length - 1]!;
      const orphan: WorkerJournalRecord = {
        v: 1,
        runId: first.runId,
        writerId: group.writerId,
        seq: Math.max(...group.records.map((record) => record.seq)) + 1,
        kind: "tool_end",
        callId: group.callId,
        status: "orphan_crashed",
      };
      group.records.push(orphan);
      synthesized.set(last, orphan);
    } else {
      openCalls.push({ callId: group.callId, writerId: group.writerId, seq: group.start?.seq ?? first.seq });
    }
  }
  const merged: WorkerJournalRecord[] = [];
  for (const record of causalRecords) {
    merged.push(record);
    const orphan = synthesized.get(record);
    if (orphan) merged.push(orphan);
  }
  const writerRows = [...writers.values()].sort((a, b) => a.writerId.localeCompare(b.writerId));
  tornTails.sort((a, b) => a.writerId.localeCompare(b.writerId));
  const fingerprint = createHash("sha256").update(JSON.stringify({
    records: merged,
    writers: writerRows,
    tornTails,
    malformedRecords,
  })).digest("hex");
  return { records: merged, openCalls, writers: writerRows, tornTails, malformedRecords, fingerprint };
}

/** Read all writer segments without trusting directory order or timestamps. */
export function readWorkerJournal(runDir: string): WorkerJournalSnapshot {
  return readJournalInternal(runDir);
}

/** Read a journal and require every record to belong to the expected run. */
export function readWorkerJournalForRun(runDir: string, runId: string): WorkerJournalSnapshot {
  if (!COMPATIBLE_RUN_ID_PATTERN.test(runId)) throw new TypeError("invalid worker run id");
  return readJournalInternal(runDir, runId);
}

export function openWorkerJournal(input: { runDir: string; runId: string; writerId?: string }): WorkerJournalWriter {
  if (!COMPATIBLE_RUN_ID_PATTERN.test(input.runId)) throw new TypeError("invalid worker run id");
  const journalDir = workerDiffJournalDir(input.runDir);
  if (existsSync(journalDir)) assertRealDirectoryChain(journalDir, input.runDir);
  const priorWriters = existsSync(journalDir)
    ? readdirSync(journalDir).filter((name) => name.endsWith(".jsonl")).map((name) => name.slice(0, -".jsonl".length)).sort()
    : [];
  const writerId = input.writerId ?? randomBytes(16).toString("hex");
  // Validate the id before creating the segment.
  workerDiffJournalSegmentPath(input.runDir, writerId);
  return new JournalWriter(input.runDir, input.runId, writerId, priorWriters);
}
