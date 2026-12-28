import { afterAll, describe, expect, mock, test } from "bun:test";
import * as realChildProcess from "node:child_process";
import { promisify } from "node:util";

// This suite mocks a node: builtin, so the repository gate runs it in its own
// process. Keep the real exports for restoration and snapshot them before the
// mock: namespace objects are live under Bun's retroactive mock.module.
const realChildProcessExports = { ...realChildProcess };
const calls: Array<{ file: string; args: string[] }> = [];
let workspaceId: string | null = "workspace";
const remoteCwd = '{"dev":"/srv/dev","prod":"/srv/prod"}';
const childEnv = { PI_REMOTE_ENV: "dev", PI_REMOTE_CWD: remoteCwd };

const execFile = Object.assign(
  (..._args: unknown[]) => {
    throw new Error("the callback execFile form is not used by this test");
  },
  {
    [promisify.custom]: async (file: string, args: string[]) => {
      calls.push({ file, args });
      if (args[0] === "pane" && args[1] === "current") {
        return {
          stdout: JSON.stringify({ result: { pane: { workspace_id: workspaceId } } }),
          stderr: "",
        };
      }
      if (args[0] === "tab" && args[1] === "create") {
        return {
          stdout: JSON.stringify({
            result: { root_pane: { pane_id: "w9:pTab" }, tab: { tab_id: "w9:tTab" } },
          }),
          stderr: "",
        };
      }
      if (args[0] === "pane" && args[1] === "split") {
        return {
          stdout: JSON.stringify({
            result: { pane: { pane_id: "w9:pSplit", tab_id: "w9:tSplit" } },
          }),
          stderr: "",
        };
      }
      throw new Error(`unexpected herdr argv: ${args.join(" ")}`);
    },
  },
);

mock.module("node:child_process", () => ({ execFile }));
const { createChildPane } = await import("./herdr.js?environment-argv-test");

afterAll(() => {
  mock.module("node:child_process", () => realChildProcessExports);
});

function expectEnvArgv(args: string[]): void {
  expect(args.slice(-4)).toEqual([
    "--env",
    "PI_REMOTE_ENV=dev",
    "--env",
    `PI_REMOTE_CWD=${remoteCwd}`,
  ]);
}

describe("herdr environment argv handoff", () => {
  test("tab creation forwards every environment entry as --env", async () => {
    workspaceId = "workspace";
    calls.length = 0;
    const result = await createChildPane("/work", "worker sub-1", childEnv);
    expect(result).toEqual({ paneId: "w9:pTab", tabId: "w9:tTab" });
    const tabCall = calls.find((call) => call.args[0] === "tab" && call.args[1] === "create");
    expect(tabCall).toBeDefined();
    expectEnvArgv(tabCall!.args);
  });

  test("pane-split fallback forwards the same environment entries", async () => {
    workspaceId = null;
    calls.length = 0;
    const result = await createChildPane("/work", "worker sub-2", childEnv);
    expect(result).toEqual({ paneId: "w9:pSplit", tabId: "w9:tSplit" });
    const splitCall = calls.find((call) => call.args[0] === "pane" && call.args[1] === "split");
    expect(splitCall).toBeDefined();
    expectEnvArgv(splitCall!.args);
  });
});
