import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  readdirSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../lib/git-env.js";
import { finalizeWorkerDiff, readWorkerDiffBundle } from "./worker-diff.js";
import { readWorkerJournal } from "./worker-journal.js";
import {
  captureWorkerBaseline,
  classifyNonGitCommand,
  createCaptureIO,
  writeWorkerBaselineError,
  registerWorkerDiffHooks,
} from "./worker-capture.js";
import { workerDiffSnapshotIndexPath } from "./rundir.js";
import type { WorkerDiffHookAPI } from "./worker-artifacts.js";

const dirs: string[] = [];
const runId = "sub-ab12";
const makeDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", args, { cwd, env: gitEnv(process.env), encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result;
};

const initRepo = () => {
  const root = makeDir("worker-capture-repo-");
  git(root, "init", "-q");
  return root;
};

const writeMeta = (runDir: string, cwd: string) => {
  writeFileSync(
    join(runDir, "meta.json"),
    JSON.stringify({
      runId,
      agent: "worker",
      task: "task",
      cwd,
      workspaceRoot: cwd,
      environment: "local",
      status: "done",
    }),
  );
};

const readSnapshot = (runDir: string, id: string) => {
  const index = JSON.parse(readFileSync(workerDiffSnapshotIndexPath(runDir, id), "utf8")) as {
    version: number;
    files: Array<{ path: string; sha256: string }>;
  };
  const contents = new Map<string, string>();
  for (const entry of index.files) {
    contents.set(entry.path, readFileSync(join(runDir, "worker-diff", "snapshots", id, "objects", entry.sha256), "utf8"));
  }
  return { index, contents };
};

type Handler = (...args: never[]) => unknown;
const fakeHookApi = () => {
  const handlers = new Map<string, Handler[]>();
  const api: WorkerDiffHookAPI = {
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler as unknown as Handler);
      handlers.set(event, list);
    },
  };
  return { api, handlers };
};

const workerEnv = (runDir: string): NodeJS.ProcessEnv => ({
  PI_SUBAGENT_RUN_DIR: runDir,
  PI_SUBAGENT_RUN_ID: runId,
  PI_SUBAGENT_AGENT: "worker",
  PI_REMOTE_ENV: "local",
});

const withCwd = async (cwd: string, fn: () => Promise<void>) => {
  const previous = process.cwd();
  process.chdir(cwd);
  try {
    await fn();
  } finally {
    process.chdir(previous);
  }
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("worker diff capture", () => {
  test("discovers the repository root and snapshots pre-existing worktree content", async () => {
    const root = initRepo();
    const cwd = join(root, "nested");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(root, "tracked.txt"), "committed\n");
    git(root, "add", "tracked.txt");
    git(root, "-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "initial");
    writeFileSync(join(root, "tracked.txt"), "pre-existing change\n");
    writeFileSync(join(cwd, "nested.txt"), "nested\n");

    const runDir = makeDir("worker-capture-run-");
    await captureWorkerBaseline({ runDir, runId, task: "task", cwd, environment: "local" });

    const snapshot = readSnapshot(runDir, "baseline");
    expect(snapshot.index.version).toBe(1);
    expect(snapshot.contents.get(join(root, "tracked.txt"))).toBe("pre-existing change\n");
    expect(snapshot.contents.get(join(cwd, "nested.txt"))).toBe("nested\n");
    expect([...snapshot.index.files.map((f) => f.path)]).toContain(join(root, "tracked.txt"));
  });

  test("captures a bash edit, untracked and ignored files, and a deletion through per-tool snapshots", async () => {
    const root = initRepo();
    const path = join(root, "a.txt");
    writeFileSync(path, "before\n");
    const runDir = makeDir("worker-capture-run-");
    writeMeta(runDir, root);

    await withCwd(root, async () => {
      const { api, handlers } = fakeHookApi();
      const writer = registerWorkerDiffHooks(api, workerEnv(runDir));
      expect(writer).toBeDefined();
      const start = handlers.get("tool_execution_start")![0];
      const call = handlers.get("tool_call")![0];
      const result = handlers.get("tool_result")![0];
      const end = handlers.get("tool_execution_end")![0];
      const event = { toolCallId: "bash-1", toolName: "bash", input: { command: "edit a.txt" } };

      (start as (event: typeof event) => void)(event);
      await (call as (event: typeof event) => Promise<void>)(event);
      writeFileSync(path, "after\n");
      writeFileSync(join(root, ".gitignore"), "generated.txt\n");
      writeFileSync(join(root, "generated.txt"), "generated\n");
      await (result as (event: typeof event) => Promise<void>)(event);
      (end as (event: { toolCallId: string; isError: boolean; durationMs: number }) => void)({
        toolCallId: "bash-1",
        isError: false,
        durationMs: 1,
      });

      const editEvent = { toolCallId: "bash-2", toolName: "bash", input: { command: "rm a.txt" } };
      (start as (event: typeof editEvent) => void)(editEvent);
      await (call as (event: typeof editEvent) => Promise<void>)(editEvent);
      rmSync(path);
      await (result as (event: typeof editEvent) => Promise<void>)(editEvent);
      (end as (event: { toolCallId: string; isError: boolean; durationMs: number }) => void)({
        toolCallId: "bash-2",
        isError: false,
        durationMs: 1,
      });
      writer!.close();
    });

    finalizeWorkerDiff({ runDir, runId });
    const bundle = readWorkerDiffBundle(runDir);
    expect(bundle.manifest.status).toBe("complete");
    const diff = bundle.diff.toString("utf8");
    expect(diff).toContain("-before");
    expect(diff).toContain("+after");
    expect(diff).toContain("generated.txt");
    expect(diff).toContain("/dev/null");
  });

  test("uses the run cwd as the boundary for a non-git workspace", async () => {
    const cwd = makeDir("worker-capture-nongit-");
    writeFileSync(join(cwd, "only.txt"), "only\n");
    const runDir = makeDir("worker-capture-run-");

    expect(await createCaptureIO("local").gitRoot(cwd)).toBeUndefined();
    await captureWorkerBaseline({ runDir, runId, task: "task", cwd, environment: "local" });

    const snapshot = readSnapshot(runDir, "baseline");
    expect(snapshot.contents.get(join(cwd, "only.txt"))).toBe("only\n");
  });

  test("uses injected capture IO and filters the run's own worker-diff directory", async () => {
    const runDir = makeDir("worker-capture-run-");
    await captureWorkerBaseline({
      runDir,
      runId,
      task: "task",
      cwd: "/fake/cwd",
      environment: "local",
      io: {
        async gitRoot() {
          return "/fake/root";
        },
        async snapshot() {
          return new Map<string, Buffer>([
            ["/fake/root/a.txt", Buffer.from("a\n")],
            [join(runDir, "worker-diff", "control"), Buffer.from("control\n")],
          ]);
        },
      },
    });

    const snapshot = readSnapshot(runDir, "baseline");
    expect(snapshot.index.files.map((f) => f.path)).toEqual(["/fake/root/a.txt"]);
    expect(snapshot.contents.get("/fake/root/a.txt")).toBe("a\n");
  });

  test("local snapshots exclude .git metadata and do not follow symlinks", async () => {
    const root = initRepo();
    const outside = makeDir("worker-capture-outside-");
    writeFileSync(join(outside, "secret.txt"), "secret\n");
    symlinkSync(join(outside, "secret.txt"), join(root, "link.txt"));
    writeFileSync(join(root, "real.txt"), "real\n");

    const snapshot = await createCaptureIO("local").snapshot(root);
    expect([...snapshot.keys()].some((path) => path.includes("/.git/"))).toBe(false);
    expect(snapshot.has(join(root, "link.txt"))).toBe(false);
    expect(snapshot.get(join(root, "real.txt"))?.toString("utf8")).toBe("real\n");
  });

  test("remote capture fails closed instead of falling back to a local tree", async () => {
    const io = createCaptureIO("devhost");
    await expect(io.gitRoot("/home/joseph/.pi")).rejects.toThrow(/remote.*unavailable|refusing local fallback/i);
    await expect(io.snapshot("/home/joseph/.pi")).rejects.toThrow(/remote.*unavailable|refusing local fallback/i);

    const runDir = makeDir("worker-capture-run-");
    await expect(
      captureWorkerBaseline({ runDir, runId, task: "task", cwd: "/home/joseph/.pi", environment: "devhost" }),
    ).rejects.toThrow();
    expect(existsSync(join(runDir, "worker-diff", "snapshots", "baseline"))).toBe(false);
  });

  test("marks blocked calls not_executed without fabricating snapshots", async () => {
    const root = initRepo();
    const runDir = makeDir("worker-capture-run-");
    await withCwd(root, async () => {
      const { api, handlers } = fakeHookApi();
      const writer = registerWorkerDiffHooks(api, workerEnv(runDir));
      expect(writer).toBeDefined();
      (handlers.get("tool_execution_start")![0] as (event: unknown) => void)({
        toolCallId: "blocked-1",
        toolName: "bash",
        input: { command: "blocked" },
      });
      (handlers.get("tool_execution_end")![0] as (event: unknown) => void)({
        toolCallId: "blocked-1",
        isError: true,
      });
      writer!.close();
    });

    const journal = readWorkerJournal(runDir);
    expect(journal.openCalls).toEqual([]);
    expect(journal.records.some((r) => r.callId === "blocked-1" && r.kind === "tool_end" && r.status === "not_executed")).toBe(true);
    expect(journal.records.some((r) => r.callId === "blocked-1" && (r.kind === "tool_before" || r.kind === "tool_after"))).toBe(false);
  });

  test("registers no hooks for non-worker agents", () => {
    const runDir = makeDir("worker-capture-run-");
    const { api, handlers } = fakeHookApi();
    expect(registerWorkerDiffHooks(api, { ...workerEnv(runDir), PI_SUBAGENT_AGENT: "reviewer" })).toBeUndefined();
    expect(handlers.size).toBe(0);
  });
  test("persists the git root for a nested cwd", async () => {
    const root = initRepo();
    const cwd = join(root, "nested");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(root, "outside.txt"), "outside\n");
    const runDir = makeDir("worker-capture-run-");
    await captureWorkerBaseline({ runDir, runId, task: "task", cwd, environment: "local" });
    const snapshot = readSnapshot(runDir, "baseline");
    expect(snapshot.index.root).toBe(root);
    expect(snapshot.contents.get(join(root, "outside.txt"))).toBe("outside\n");
  });

  test("gives each writer distinct snapshot ids", async () => {
    const root = initRepo();
    const runDir = makeDir("worker-capture-run-");
    writeMeta(runDir, root);
    await withCwd(root, async () => {
      const first = fakeHookApi();
      const second = fakeHookApi();
      const writerA = registerWorkerDiffHooks(first.api, workerEnv(runDir))!;
      const writerB = registerWorkerDiffHooks(second.api, workerEnv(runDir))!;
      for (const [api, callId] of [[first, "a"], [second, "b"]] as const) {
        const event = { toolCallId: callId, toolName: "bash", input: { command: "edit" } };
        (api.handlers.get("tool_execution_start")![0] as (event: unknown) => void)(event);
        await (api.handlers.get("tool_call")![0] as (event: unknown) => Promise<void>)(event);
      }
      const ids = readdirSync(join(runDir, "worker-diff", "snapshots")).filter((name) => name.includes("-tool-"));
      expect(new Set(ids).size).toBe(2);
      writerA.close();
      writerB.close();
    });
  });

  test("does not silently fall back when git root discovery fails", async () => {
    const root = initRepo();
    const runDir = makeDir("worker-capture-run-");
    writeMeta(runDir, root);
    await withCwd(root, async () => {
      const { api, handlers } = fakeHookApi();
      const io = {
        async gitRoot() {
          throw new Error("git failed");
        },
        async snapshot() {
          return new Map<string, Buffer>();
        },
      };
      const writer = registerWorkerDiffHooks(api, workerEnv(runDir), { io })!;
      const event = { toolCallId: "root-error", toolName: "bash", input: { command: "edit" } };
      (handlers.get("tool_execution_start")![0] as (event: unknown) => void)(event);
      await (handlers.get("tool_call")![0] as (event: unknown) => Promise<void>)(event);
      writer.close();
    });
    finalizeWorkerDiff({ runDir, runId });
    const manifest = JSON.parse(readFileSync(join(runDir, "worker-diff", "manifest.json"), "utf8"));
    expect(manifest.status).toBe("incomplete");
  });

  test("excludes active and sibling run-control files from snapshots", async () => {
    const root = initRepo();
    const runDir = join(root, "subagent-runs", "sub-ab12");
    mkdirSync(runDir, { recursive: true });
    writeMeta(runDir, root);
    writeFileSync(join(runDir, "system-prompt.md"), "prompt\n");
    writeFileSync(join(runDir, "reports.jsonl"), "report\n");
    const sibling = join(root, "subagent-runs", "sub-ffff");
    mkdirSync(sibling, { recursive: true });
    writeFileSync(join(sibling, "meta.json"), "sibling\n");
    writeFileSync(join(root, "project.txt"), "project\n");
    writeFileSync(join(root, "subagent-runs", "notes.txt"), "project notes\n");
    await withCwd(root, async () => {
      const { api, handlers } = fakeHookApi();
      const writer = registerWorkerDiffHooks(api, workerEnv(runDir))!;
      const event = { toolCallId: "controls", toolName: "bash", input: { command: "edit" } };
      (handlers.get("tool_execution_start")![0] as (event: unknown) => void)(event);
      await (handlers.get("tool_call")![0] as (event: unknown) => Promise<void>)(event);
      writer.close();
      const snapshot = readSnapshot(runDir, [...readdirSync(join(runDir, "worker-diff", "snapshots"))].find((name) => name.includes("-tool-"))!);
      expect(snapshot.index.files.map((file) => file.path)).toContain(join(root, "project.txt"));
      expect(snapshot.index.files.map((file) => file.path)).toContain(join(root, "subagent-runs", "notes.txt"));
      expect(snapshot.index.files.map((file) => file.path).some((path) => path.startsWith(join(root, "subagent-runs", "sub-")))).toBe(false);
    });
  });

  test("defers on_halt after-snapshots until its watches finish", async () => {
    const root = initRepo();
    const path = join(root, "background.txt");
    writeFileSync(path, "before\n");
    const runDir = makeDir("worker-capture-run-");
    writeMeta(runDir, root);
    let watches = ["watch-1"];
    await withCwd(root, async () => {
      const { api, handlers } = fakeHookApi();
      const writer = registerWorkerDiffHooks(api, workerEnv(runDir), { pendingWatchIds: () => watches })!;
      const event = { toolCallId: "halt-1", toolName: "on_halt", input: { command: "edit background" } };
      (handlers.get("tool_execution_start")![0] as (event: unknown) => void)(event);
      await (handlers.get("tool_call")![0] as (event: unknown) => Promise<void>)(event);
      await (handlers.get("tool_result")![0] as (event: unknown) => Promise<void>)(event);
      (handlers.get("tool_execution_end")![0] as (event: unknown) => void)({ toolCallId: "halt-1", isError: false, durationMs: 1 });
      writeFileSync(path, "after\n");
      watches = [];
      await (handlers.get("agent_end")![0] as () => Promise<void>)();
      writer.close();
    });
    finalizeWorkerDiff({ runDir, runId });
    expect(readWorkerDiffBundle(runDir).diff.toString("utf8")).toContain("+after");
  });

  test("leaves on_halt open and incomplete while watches remain live", async () => {
    const root = initRepo();
    const runDir = makeDir("worker-capture-run-");
    writeMeta(runDir, root);
    await withCwd(root, async () => {
      const { api, handlers } = fakeHookApi();
      const writer = registerWorkerDiffHooks(api, workerEnv(runDir), { pendingWatchIds: () => ["watch-1"] })!;
      const event = { toolCallId: "halt-live", toolName: "on_halt", input: { command: "edit" } };
      (handlers.get("tool_execution_start")![0] as (event: unknown) => void)(event);
      await (handlers.get("tool_call")![0] as (event: unknown) => Promise<void>)(event);
      await (handlers.get("tool_result")![0] as (event: unknown) => Promise<void>)(event);
      (handlers.get("tool_execution_end")![0] as (event: unknown) => void)({ toolCallId: "halt-live", isError: false, durationMs: 1 });
      await (handlers.get("agent_end")![0] as () => Promise<void>)();
      writer.close();
    });
    finalizeWorkerDiff({ runDir, runId });
    const manifest = JSON.parse(readFileSync(join(runDir, "worker-diff", "manifest.json"), "utf8"));
    expect(manifest.status).toBe("incomplete");
    expect(readWorkerJournal(runDir).openCalls.length).toBe(1);
  });

});

describe("worker capture metadata and non-git boundaries", () => {
  test("records symlink targets and modes without following the links", async () => {
    const root = initRepo();
    const outside = makeDir("worker-capture-outside-");
    writeFileSync(join(outside, "secret.txt"), "secret\n");
    symlinkSync(join(outside, "secret.txt"), join(root, "link.txt"));
    writeFileSync(join(root, "mode.txt"), "mode\n");
    chmodSync(join(root, "mode.txt"), 0o755);
    const runDir = makeDir("worker-capture-run-");
    await captureWorkerBaseline({ runDir, runId, task: "task", cwd: root, environment: "local" });
    const index = JSON.parse(readFileSync(workerDiffSnapshotIndexPath(runDir, "baseline"), "utf8")) as {
      files: Array<{ path: string; mode?: number; target?: string }>;
    };
    const link = index.files.find((entry) => entry.path === join(root, "link.txt"));
    expect(link?.target).toBe(join(outside, "secret.txt"));
    expect(link?.mode! & 0o170000).toBe(0o120000);
    expect(index.files.find((entry) => entry.path === join(root, "mode.txt"))?.mode! & 0o777).toBe(0o755);
  });

  test("limits non-git diagnostics to explicit outside or dynamic write destinations", () => {
    const root = makeDir("worker-capture-root-");
    const cwd = join(root, "nested");
    mkdirSync(cwd);
    expect(classifyNonGitCommand("bash", { command: "echo ok > inside.txt" }, cwd, root)).toEqual([]);
    expect(classifyNonGitCommand("bash", { command: "echo bad > ../../outside.txt" }, cwd, root)).toEqual([
      "shell write destination is outside the capture root: ../../outside.txt",
    ]);
    expect(classifyNonGitCommand("bash", { command: "echo bad > \"$OUT\"" }, cwd, root)).toEqual([
      "shell write destination is dynamic and cannot be bounded: $OUT",
    ]);
    expect(classifyNonGitCommand("write", { path: "../../outside.txt" }, cwd, root)).toEqual([
      "write path is outside the capture root: ../../outside.txt",
    ]);
    expect(classifyNonGitCommand("bash", { command: "cp inside.txt /tmp/outside.txt" }, cwd, root)).toEqual([
      "shell write destination is outside the capture root: /tmp/outside.txt",
    ]);
    expect(classifyNonGitCommand("bash", { command: "mv inside.txt ../../outside.txt" }, cwd, root)).toEqual([
      "shell write destination is outside the capture root: ../../outside.txt",
    ]);
    expect(classifyNonGitCommand("bash", { command: "sed -i s/a/b/ ../../outside.txt" }, cwd, root)).toEqual([
      "shell write destination is outside the capture root: ../../outside.txt",
    ]);
    expect(classifyNonGitCommand("powershell", { command: "Set-Content -Path ../../outside.txt -Value x" }, cwd, root)).toEqual([
      "shell write destination is outside the capture root: ../../outside.txt",
    ]);
    expect(classifyNonGitCommand("bash", { command: "echo bad > ~/outside.txt" }, cwd, root)).toEqual([
      "shell write destination is unbounded: ~/outside.txt",
    ]);
    expect(classifyNonGitCommand("bash", { command: "cp inside.txt inside-copy.txt" }, cwd, root)).toEqual([]);
    expect(classifyNonGitCommand("on_halt", { command: "echo x > ../../outside.txt" }, cwd, root)).toEqual([
      "shell write destination is outside the capture root: ../../outside.txt",
    ]);
    expect(classifyNonGitCommand("bash", { command: "echo x > foo/../../../../outside.txt" }, cwd, root)).toEqual([
      "shell write destination is outside the capture root: foo/../../../../outside.txt",
    ]);
  });
});

describe("worker capture non-git hook diagnostics", () => {
  test("marks an outside shell destination incomplete when a baseline proves non-git", async () => {
    const cwd = makeDir("worker-capture-nongit-");
    writeFileSync(join(cwd, "a.txt"), "before\n");
    const runDir = makeDir("worker-capture-run-");
    writeMeta(runDir, cwd);
    await captureWorkerBaseline({ runDir, runId, task: "task", cwd, environment: "local" });
    const { api, handlers } = fakeHookApi();
    const writer = registerWorkerDiffHooks(api, workerEnv(runDir));
    const event = { toolCallId: "shell-out", toolName: "bash", input: { command: "echo bad > ../../outside.txt" } };
    (handlers.get("tool_execution_start")![0] as (event: unknown) => void)(event);
    await (handlers.get("tool_call")![0] as (event: unknown) => Promise<void>)(event);
    writeFileSync(join(cwd, "a.txt"), "after\n");
    await (handlers.get("tool_result")![0] as (event: unknown) => Promise<void>)(event);
    (handlers.get("tool_execution_end")![0] as (event: unknown) => void)({ toolCallId: "shell-out", isError: false, durationMs: 1 });
    writer.close();
    finalizeWorkerDiff({ runDir, runId });
    const manifest = JSON.parse(readFileSync(join(runDir, "worker-diff", "manifest.json"), "utf8"));
    expect(manifest.status).toBe("incomplete");
    expect(manifest.diagnostics.join("\n")).toContain("shell write destination is outside the capture root");
  });
});

describe("worker baseline capture failure persistence", () => {
  test("keeps a durable incomplete bundle after finalization", async () => {
    const cwd = makeDir("worker-capture-cwd-");
    const runDir = makeDir("worker-capture-run-");
    writeMeta(runDir, cwd);
    await writeWorkerBaselineError({ runDir, runId, cwd, error: new Error("injected baseline failure") });
    finalizeWorkerDiff({ runDir, runId });
    const manifest = JSON.parse(readFileSync(join(runDir, "worker-diff", "manifest.json"), "utf8"));
    expect(manifest.status).toBe("incomplete");
    expect(manifest.diagnostics.join("\n")).toContain("injected baseline failure");
  });
});

describe("worker capture reopen handle", () => {
  test("reuses registered hooks and records later events in a new writer", async () => {
    const cwd = makeDir("worker-capture-reopen-");
    const runDir = makeDir("worker-capture-run-");
    writeMeta(runDir, cwd);
    const io = {
      async gitRoot() { return cwd; },
      async snapshot() { return new Map<string, Buffer>(); },
    };
    const { api, handlers } = fakeHookApi();
    const writer = registerWorkerDiffHooks(api, workerEnv(runDir), { io })!;
    const first = { toolCallId: "first", toolName: "bash", input: { command: "edit" } };
    (handlers.get("tool_execution_start")![0] as (event: unknown) => void)(first);
    await (handlers.get("tool_call")![0] as (event: unknown) => Promise<void>)(first);
    await (handlers.get("tool_result")![0] as (event: unknown) => Promise<void>)(first);
    (handlers.get("tool_execution_end")![0] as (event: unknown) => void)({ toolCallId: "first", isError: false, durationMs: 1 });
    writer.close();
    writer.reopen();
    const second = { toolCallId: "second", toolName: "bash", input: { command: "edit" } };
    (handlers.get("tool_execution_start")![0] as (event: unknown) => void)(second);
    await (handlers.get("tool_call")![0] as (event: unknown) => Promise<void>)(second);
    await (handlers.get("tool_result")![0] as (event: unknown) => Promise<void>)(second);
    (handlers.get("tool_execution_end")![0] as (event: unknown) => void)({ toolCallId: "second", isError: false, durationMs: 1 });
    writer.close();
    const journal = readWorkerJournal(runDir);
    expect(new Set(journal.records.map((record) => record.writerId)).size).toBe(2);
    expect(journal.records.some((record) => record.callId === "second")).toBe(true);
  });
});
