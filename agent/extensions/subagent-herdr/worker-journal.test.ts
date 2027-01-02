import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openWorkerJournal, readWorkerJournal } from "./worker-journal.js";

const dirs: string[] = [];
const makeDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "worker-journal-"));
  dirs.push(dir);
  return dir;
};
const writerId = (letter: string) => letter.repeat(32);
const event = (callId: string) => ({ toolCallId: callId, toolName: "edit", input: { path: "x" } });

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("worker journal", () => {
  test("merges writers deterministically and closes executed calls", () => {
    const runDir = makeDir();
    const runId = "sub-ab12";
    const a = openWorkerJournal({ runDir, runId, writerId: writerId("a") });
    const b = openWorkerJournal({ runDir, runId, writerId: writerId("b") });
    a.startTool(event("a1"));
    b.startTool(event("b1"));
    b.beforeTool(event("b1"), "before-b");
    b.afterTool(event("b1"), "after-b");
    b.endTool({ toolCallId: "b1", isError: false, durationMs: 1 });
    a.beforeTool(event("a1"), "before-a");
    a.afterTool(event("a1"), "after-a");
    a.endTool({ toolCallId: "a1", isError: false, durationMs: 1 });
    a.close();
    b.close();
    const first = readWorkerJournal(runDir);
    const second = readWorkerJournal(runDir);
    expect(first.fingerprint).toBe(second.fingerprint);
    expect(first.openCalls).toEqual([]);
    expect(first.records.filter((r) => r.kind === "tool_end").map((r) => r.status)).toEqual(["executed", "executed"]);
    expect(first.writers.every((w) => w.state === "ended")).toBe(true);
  });

  test("marks blocked calls not_executed and preserves valid records before a torn tail", () => {
    const runDir = makeDir();
    const runId = "sub-ab12";
    const writer = openWorkerJournal({ runDir, runId, writerId: writerId("c") });
    writer.startTool(event("blocked"));
    writer.endTool({ toolCallId: "blocked", isError: true });
    writer.close();
    const segment = join(runDir, "worker-diff", "journal", `${writerId("c")}.jsonl`);
    writeFileSync(segment, `${readFileSync(segment, "utf8")}{torn`, "utf8");
    const snapshot = readWorkerJournal(runDir);
    expect(snapshot.records.find((r) => r.kind === "tool_end")?.status).toBe("not_executed");
    expect(snapshot.tornTails).toHaveLength(1);
    expect(snapshot.openCalls).toEqual([]);
  });

  test("a takeover closes an abandoned writer call as orphan_crashed", () => {
    const runDir = makeDir();
    const runId = "sub-ab12";
    const a = openWorkerJournal({ runDir, runId, writerId: writerId("d") });
    a.startTool(event("orphan"));
    const b = openWorkerJournal({ runDir, runId, writerId: writerId("e") });
    b.close();
    const snapshot = readWorkerJournal(runDir);
    expect(snapshot.records.some((r) => r.callId === "orphan" && r.status === "orphan_crashed")).toBe(true);
    a.close();
  });
  test("preserves causal call order rather than sorting by callId", () => {
    const runDir = makeDir();
    const runId = "sub-ab12";
    const writer = openWorkerJournal({ runDir, runId, writerId: writerId("f") });
    writer.startTool(event("call-b"));
    writer.startTool(event("call-a"));
    writer.close();
    const snapshot = readWorkerJournal(runDir);
    expect(snapshot.records.filter((r) => r.kind === "tool_start").map((r) => r.callId)).toEqual(["call-b", "call-a"]);
  });

  test("a takeover targets the prior writer and keeps a live writer open", () => {
    const runDir = makeDir();
    const runId = "sub-ab12";
    const a = openWorkerJournal({ runDir, runId, writerId: writerId("a") });
    a.startTool(event("orphan-a"));
    a.boundary("turn_boundary");
    const b = openWorkerJournal({ runDir, runId, writerId: writerId("b") });
    b.startTool(event("live-b"));
    const snapshot = readWorkerJournal(runDir);
    expect(snapshot.writers.find((w) => w.writerId === writerId("a"))?.state).toBe("crashed");
    expect(snapshot.writers.find((w) => w.writerId === writerId("b"))?.state).toBe("open");
    expect(snapshot.records.some((r) => r.callId === "orphan-a" && r.status === "orphan_crashed")).toBe(true);
    expect(snapshot.openCalls.map((call) => call.callId)).toEqual(["live-b"]);
    a.close();
    b.close();
  });

  test("rejects a symlinked journal segment", () => {
    const runDir = makeDir();
    const journalDir = join(runDir, "worker-diff", "journal");
    mkdirSync(journalDir, { recursive: true });
    const real = join(runDir, "real.jsonl");
    writeFileSync(real, "", "utf8");
    symlinkSync(real, join(journalDir, `${writerId("a")}.jsonl`));
    expect(() => readWorkerJournal(runDir)).toThrow();
  });


  test("keeps turn boundaries in causal position", () => {
    const runDir = makeDir();
    const runId = "sub-ab12";
    const writer = openWorkerJournal({ runDir, runId, writerId: writerId("a") });
    writer.startTool(event("call-b"));
    writer.boundary("turn_boundary");
    writer.startTool(event("call-a"));
    writer.close();
    const snapshot = readWorkerJournal(runDir);
    const kinds = snapshot.records.map((record) => record.kind);
    expect(kinds.indexOf("turn_boundary")).toBeGreaterThan(kinds.indexOf("tool_start"));
    expect(kinds.indexOf("turn_boundary")).toBeLessThan(kinds.lastIndexOf("tool_start"));
  });

  test("rejects a dense-sequence gap", () => {
    const runDir = makeDir();
    const runId = "sub-ab12";
    const writer = openWorkerJournal({ runDir, runId, writerId: writerId("b") });
    writer.startTool(event("call"));
    writer.close();
    const segment = join(runDir, "worker-diff", "journal", `${writerId("b")}.jsonl`);
    const lines = readFileSync(segment, "utf8").trim().split("\n");
    writeFileSync(segment, `${lines.slice(1).join("\n")}\n`);
    expect(() => readWorkerJournal(runDir)).toThrow(/sequence gap/);
  });

  test("rejects a segment filename and record writer mismatch", () => {
    const runDir = makeDir();
    const runId = "sub-ab12";
    const writer = openWorkerJournal({ runDir, runId, writerId: writerId("c") });
    writer.startTool(event("call"));
    writer.close();
    const segment = join(runDir, "worker-diff", "journal", `${writerId("c")}.jsonl`);
    renameSync(segment, join(runDir, "worker-diff", "journal", `${writerId("d")}.jsonl`));
    expect(() => readWorkerJournal(runDir)).toThrow(/writer mismatch/);
  });

  test("rejects invalid UTF-8 in a complete journal line", () => {
    const runDir = makeDir();
    const runId = "sub-ab12";
    const writer = openWorkerJournal({ runDir, runId, writerId: writerId("e") });
    writer.startTool(event("call"));
    writer.close();
    const segment = join(runDir, "worker-diff", "journal", `${writerId("e")}.jsonl`);
    writeFileSync(segment, Buffer.concat([readFileSync(segment), Buffer.from([0xff, 0x0a])]));
    expect(() => readWorkerJournal(runDir)).toThrow();
  });
});

describe("worker journal legacy takeover compatibility", () => {
  test("accepts a legacy takeover without causedBy", () => {
    const runDir = makeDir();
    const writer = openWorkerJournal({ runDir, runId: "sub-ab12", writerId: writerId("a") });
    writer.boundary("takeover");
    writer.close();
    const snapshot = readWorkerJournal(runDir);
    expect(snapshot.malformedRecords).toBe(0);
    expect(snapshot.records.some((record) => record.kind === "takeover" && record.causedBy === undefined)).toBe(true);
  });

  test("rejects a present malformed causedBy", () => {
    const runDir = makeDir();
    const writer = writerId("b");
    const segment = join(runDir, "worker-diff", "journal", `${writer}.jsonl`);
    mkdirSync(dirname(segment), { recursive: true });
    writeFileSync(segment, `${JSON.stringify({ v: 1, runId: "sub-ab12", writerId: writer, seq: 1, kind: "takeover", causedBy: "bad" })}\n`);
    const snapshot = readWorkerJournal(runDir);
    expect(snapshot.malformedRecords).toBe(1);
  });
});
