import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
});
