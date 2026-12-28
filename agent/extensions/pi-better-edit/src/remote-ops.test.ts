/**
 * Contract tests for the `remote-ops` seam's environment axis: `remoteEnabled`
 * consults the per-call `withHost` slot, not only the environment, and
 * `unfileKey` decodes a stored `host::path` prefix in any ambient state.
 *
 * Hermetic: `PI_CODING_AGENT_DIR` points at a temp agent dir carrying a
 * `remoteAgent` settings fixture, and `setTunnelDepsForTesting` roots config
 * reads at an empty project dir, so the real checkout's settings never leak in.
 *
 * Run from the repo root:
 *   TMPDIR=$HOME/.cache/remote-resource-view-task7/tmp PI_CODING_AGENT_DIR="$PWD/agent" \
 *     bun test agent/extensions/pi-better-edit/src/remote-ops.test.ts
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resetEnvForTesting } from "../../lib/remote-env.js";
import { setTunnelDepsForTesting } from "../../lib/remote-tunnel.js";
import { activeHost, fileKey, remoteEnabled, unfileKey, withHost } from "./remote-ops.js";

let root: string;
let savedAgentDir: string | undefined;
let savedRemoteEnv: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "remote-ops-"));
  mkdirSync(join(root, "agent"), { recursive: true });
  writeFileSync(
    join(root, "agent", "settings.json"),
    JSON.stringify({
      remoteAgent: {
        hosts: { dev: { remote: "user@devhost", remoteCwd: "/srv/a" } },
      },
    }),
  );
  mkdirSync(join(root, "proj"), { recursive: true });
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  savedRemoteEnv = process.env.PI_REMOTE_ENV;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  delete process.env.PI_REMOTE_ENV;
  resetEnvForTesting();
  setTunnelDepsForTesting({ cwd: join(root, "proj") });
});

afterEach(() => {
  setTunnelDepsForTesting(undefined);
  resetEnvForTesting();
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  if (savedRemoteEnv === undefined) delete process.env.PI_REMOTE_ENV;
  else process.env.PI_REMOTE_ENV = savedRemoteEnv;
  rmSync(root, { recursive: true, force: true });
});

describe("remoteEnabled with an embedded host", () => {
  test("a withHost slot routes remotely even while the environment is local", () => {
    expect(activeHost()).toBeUndefined();
    expect(remoteEnabled()).toBe(false);
    expect(withHost("dev", () => activeHost())).toBe("dev");
    expect(withHost("dev", () => remoteEnabled())).toBe(true);
    expect(withHost("dev", () => fileKey("/srv/a/f"))).toBe("dev::/srv/a/f");
    // Outside the slot the local environment is local again.
    expect(remoteEnabled()).toBe(false);
    expect(fileKey("/srv/a/f")).toBe("/srv/a/f");
  });

  test("unfileKey decodes a host prefix in any ambient environment", () => {
    expect(unfileKey("dev::/srv/a/f")).toBe("/srv/a/f");
    expect(withHost("dev", () => unfileKey("dev::/srv/a/f"))).toBe("/srv/a/f");
    expect(unfileKey("/srv/a/f")).toBe("/srv/a/f");
    // No `/` right after `::` — not a host prefix, never shortened.
    expect(unfileKey("a::b")).toBe("a::b");
  });
});
