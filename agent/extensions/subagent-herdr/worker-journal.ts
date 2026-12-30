import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { RUN_ID_PATTERN } from "../lib/run-identity.js";
import {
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

function validRecord(value: unknown): value is WorkerJournalRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Partial<WorkerJournalRecord>;
  return record.v === 1 &&
    typeof record.runId === "string" && RUN_ID_PATTERN.test(record.runId) &&
    typeof record.writerId === "string" && /^[a-f0-9]{32,128}$/.test(record.writerId) &&
    Number.isInteger(record.seq) && (record.seq ?? 0) > 0 &&
    typeof record.kind === "string" && KINDS.has(record.kind);
}

class JournalWriter implements WorkerJournalWriter {
  readonly writerId: string;
  private readonly runDir: string;
  private readonly runId: string;
  private readonly fd: number;
  private sequence = 0;
  private closed = false;

  constructor(runDir: string, runId: string, writerId: string, hadSegments: boolean) {
    this.runDir = runDir;
    this.runId = runId;
    this.writerId = writerId;
    mkdirSync(workerDiffJournalDir(runDir), { recursive: true });
    this.fd = openSync(workerDiffJournalSegmentPath(runDir, writerId), "wx");
    if (hadSegments) this.append("takeover", {});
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
    this.boundary("writer_end");
    this.closed = true;
    closeSync(this.fd);
  }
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

/** Read all writer segments without trusting directory order or timestamps. */
export function readWorkerJournal(runDir: string): WorkerJournalSnapshot {
  const journalDir = workerDiffJournalDir(runDir);
  if (!existsSync(journalDir)) return emptySnapshot();
  const records: WorkerJournalRecord[] = [];
  const tornTails: WorkerJournalSnapshot["tornTails"] = [];
  let malformedRecords = 0;
  for (const name of readdirSync(journalDir).filter((name) => name.endsWith(".jsonl")).sort()) {
    const writerId = name.slice(0, -".jsonl".length);
    const bytes = readFileSync(join(journalDir, name));
    const text = bytes.toString("utf8");
    const lines = text.split("\n");
    if (text.length > 0 && !text.endsWith("\n")) {
      tornTails.push({ writerId, bytes: Buffer.byteLength(lines.at(-1) ?? "", "utf8") });
      lines.pop();
    }
    for (const line of lines) {
      if (line.length === 0) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (validRecord(parsed)) records.push(parsed);
        else malformedRecords++;
      } catch {
        malformedRecords++;
      }
    }
  }

  const calls = new Map<string, WorkerJournalRecord[]>();
  const boundaries: WorkerJournalRecord[] = [];
  for (const record of records) {
    if (record.callId && record.kind.startsWith("tool_")) {
      const key = record.callId;
      const group = calls.get(key) ?? [];
      group.push(record);
      calls.set(key, group);
    } else {
      boundaries.push(record);
    }
  }

  const orderedCalls = [...calls.entries()].sort(([, left], [, right]) => {
    const a = left.find((record) => record.kind === "tool_start") ?? left[0]!;
    const b = right.find((record) => record.kind === "tool_start") ?? right[0]!;
    const aOrder = a.sourceOrdinal ?? a.seq;
    const bOrder = b.sourceOrdinal ?? b.seq;
    return aOrder - bOrder || a.writerId.localeCompare(b.writerId) || (a.callId ?? "").localeCompare(b.callId ?? "");
  });
  const merged: WorkerJournalRecord[] = [];
  for (const [, group] of orderedCalls) {
    group.sort((a, b) => a.seq - b.seq || a.writerId.localeCompare(b.writerId));
    merged.push(...group);
  }
  boundaries.sort((a, b) => a.writerId.localeCompare(b.writerId) || a.seq - b.seq);
  merged.push(...boundaries);

  const writers = new Map<string, { writerId: string; state: "open" | "ended" | "crashed"; lastSeq: number }>();
  for (const record of records) {
    const current = writers.get(record.writerId) ?? { writerId: record.writerId, state: "open" as const, lastSeq: 0 };
    current.lastSeq = Math.max(current.lastSeq, record.seq);
    if (record.kind === "writer_end") current.state = "ended";
    writers.set(record.writerId, current);
  }
  const takeovers = records.filter((record) => record.kind === "takeover");
  for (const takeover of takeovers) {
    const previous = [...writers.values()].find((writer) => writer.writerId !== takeover.writerId && writer.lastSeq <= takeover.seq && writer.state !== "ended");
    if (previous) previous.state = "crashed";
  }

  const openCalls: WorkerJournalSnapshot["openCalls"] = [];
  for (const [callId, group] of calls) {
    const start = group.find((record) => record.kind === "tool_start");
    const end = group.find((record) => record.kind === "tool_end");
    if (end) continue;
    const writerId = start?.writerId ?? group[0]!.writerId;
    const seq = start?.seq ?? group[0]!.seq;
    const tookOver = takeovers.some((takeover) => takeover.writerId !== writerId);
    if (tookOver) {
      merged.push({
        v: 1,
        runId: start?.runId ?? group[0]!.runId,
        writerId,
        seq: seq + 1,
        kind: "tool_end",
        callId,
        status: "orphan_crashed",
      });
    } else {
      openCalls.push({ callId, writerId, seq });
    }
  }
  merged.sort((a, b) => {
    const aCall = a.callId ?? "";
    const bCall = b.callId ?? "";
    if (aCall !== bCall) return aCall.localeCompare(bCall);
    return a.seq - b.seq || a.writerId.localeCompare(b.writerId);
  });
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

export function openWorkerJournal(input: { runDir: string; runId: string; writerId?: string }): WorkerJournalWriter {
  if (!RUN_ID_PATTERN.test(input.runId)) throw new TypeError("invalid worker run id");
  const journalDir = workerDiffJournalDir(input.runDir);
  const hadSegments = existsSync(journalDir) && readdirSync(journalDir).some((name) => name.endsWith(".jsonl"));
  const writerId = input.writerId ?? randomBytes(16).toString("hex");
  // Validate the id before creating the segment.
  workerDiffJournalSegmentPath(input.runDir, writerId);
  return new JournalWriter(input.runDir, input.runId, writerId, hadSegments);
}
