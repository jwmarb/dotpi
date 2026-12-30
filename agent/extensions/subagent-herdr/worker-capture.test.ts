import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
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
  createCaptureIO,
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
});
