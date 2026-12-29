/**
 * Tests for the durable live-watch bridge: the snapshot the parent's
 * approval guard reads, published from the process-local watch registry.
 *
 * Run from the repo root: `bun test agent/extensions/subagent-herdr/live-watches.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createLiveWatchHooks, publishLiveWatchSnapshot } from "./live-watches.js";
import { readLiveWatchSnapshot } from "./rundir.js";
import { pendingWatchIds, resetWatchesForTesting } from "../lib/on-halt-watches.js";
import { ROOT_SESSION_ENV } from "../lib/session-identity.js";

const RUN_ID = "sub-9331";

function runDirFor(agentDirPath: string): string {
  return join(agentDirPath, "subagent-runs", RUN_ID);
}

function freshAgentDir(): string {
  const agentDirPath = mkdtempSync(join(tmpdir(), "live-watches-"));
  mkdirSync(runDirFor(agentDirPath), { recursive: true });
  return agentDirPath;
}

describe("live watch snapshot publication", () => {
  test("live watch hooks initialize, arm, and settle the durable snapshot", () => {
    resetWatchesForTesting();
    const agentDirPath = freshAgentDir();
    try {
      const hooks = createLiveWatchHooks({ PI_SUBAGENT_RUN_ID: RUN_ID }, agentDirPath);
      expect(readLiveWatchSnapshot(runDirFor(agentDirPath), RUN_ID)).toEqual([]);
      hooks.onWatch("halt-1");
      expect(pendingWatchIds()).toEqual(["halt-1"]);
      expect(readLiveWatchSnapshot(runDirFor(agentDirPath), RUN_ID)).toEqual(["halt-1"]);
      hooks.onSettle("halt-1");
      expect(pendingWatchIds()).toEqual([]);
      expect(readLiveWatchSnapshot(runDirFor(agentDirPath), RUN_ID)).toEqual([]);
      expect(JSON.parse(readFileSync(join(runDirFor(agentDirPath), "live-watches.json"), "utf-8"))).toEqual({
        version: 1,
        runId: RUN_ID,
        watchIds: [],
      });
    } finally {
      resetWatchesForTesting();
    }
  });

  test("hooks publish only the owned root session's watches", () => {
    resetWatchesForTesting();
    const agentDirPath = freshAgentDir();
    try {
      const hooks = createLiveWatchHooks({ PI_SUBAGENT_RUN_ID: RUN_ID, [ROOT_SESSION_ENV]: "root-a" }, agentDirPath);
      hooks.onWatch("halt-1", "root-a");
      hooks.onWatch("halt-2", "root-b");
      expect(readLiveWatchSnapshot(runDirFor(agentDirPath), RUN_ID)).toEqual(["halt-1"]);
      hooks.onSettle("halt-1");
      expect(readLiveWatchSnapshot(runDirFor(agentDirPath), RUN_ID)).toEqual([]);
    } finally {
      resetWatchesForTesting();
    }
  });

  test("no run id is a successful no-op and never touches the filesystem", () => {
    resetWatchesForTesting();
    const agentDirPath = mkdtempSync(join(tmpdir(), "live-watches-no-run-"));
    const hooks = createLiveWatchHooks({}, agentDirPath);
    expect(() => hooks.onWatch("halt-1")).not.toThrow();
    expect(() => hooks.onSettle("halt-1")).not.toThrow();
    expect(existsSync(join(agentDirPath, "subagent-runs"))).toBe(false);
    expect(publishLiveWatchSnapshot({}, ["halt-1"], agentDirPath)).toBe(true);
    expect(publishLiveWatchSnapshot({ PI_SUBAGENT_RUN_ID: "not-a-run-id" }, ["halt-1"], agentDirPath)).toBe(true);
    expect(existsSync(join(agentDirPath, "subagent-runs"))).toBe(false);
    resetWatchesForTesting();
  });

  test("publication failure is invalidated and never thrown into the watchdog", () => {
    resetWatchesForTesting();
    // No run directory exists, so the snapshot cannot be written.
    const agentDirPath = mkdtempSync(join(tmpdir(), "live-watches-missing-"));
    const hooks = createLiveWatchHooks({ PI_SUBAGENT_RUN_ID: RUN_ID }, agentDirPath);
    expect(() => hooks.onWatch("halt-1")).not.toThrow();
    // The registry mutation still happened even though publication failed.
    expect(pendingWatchIds()).toEqual(["halt-1"]);
    expect(readLiveWatchSnapshot(runDirFor(agentDirPath), RUN_ID)).toBeUndefined();
    expect(publishLiveWatchSnapshot({ PI_SUBAGENT_RUN_ID: RUN_ID }, ["halt-1"], agentDirPath)).toBe(false);
    expect(() => hooks.onSettle("halt-1")).not.toThrow();
    expect(pendingWatchIds()).toEqual([]);
    resetWatchesForTesting();
  });

  test("explicit watches are published verbatim", () => {
    const agentDirPath = freshAgentDir();
    expect(publishLiveWatchSnapshot({ PI_SUBAGENT_RUN_ID: RUN_ID }, ["halt-2", "halt-1"], agentDirPath)).toBe(true);
    expect(readLiveWatchSnapshot(runDirFor(agentDirPath), RUN_ID)).toEqual(["halt-2", "halt-1"]);
  });

  test("an explicit PI_SUBAGENT_RUN_DIR is authoritative over the agent-dir derivation", () => {
    const agentDirPath = mkdtempSync(join(tmpdir(), "live-watches-explicit-"));
    const explicit = mkdtempSync(join(tmpdir(), "live-watches-explicit-run-"));
    expect(publishLiveWatchSnapshot({ PI_SUBAGENT_RUN_ID: RUN_ID, PI_SUBAGENT_RUN_DIR: explicit }, ["halt-9"], agentDirPath)).toBe(true);
    expect(readLiveWatchSnapshot(explicit, RUN_ID)).toEqual(["halt-9"]);
    expect(existsSync(join(agentDirPath, "subagent-runs"))).toBe(false);
  });
});
