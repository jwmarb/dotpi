/**
 * Tests for the pure parts of subagent-herdr: run ids, the child argv
 *
 * Run from the repo root: `bun test agent/extensions/subagent-herdr/`
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";

import { discoverAgents, discoverSkillAgents, parseAgentFile, type AgentInfo } from "../lib/agents.js";
import { ENV_AGENT_DIR, agentsDir, skillsDir } from "../lib/layout.js";
import { ROOT_SESSION_ENV } from "../lib/session-identity.js";
import { resourceRoots } from "../lib/project-layer.js";
import { FALLBACK_MODEL_REF } from "../model-fallback/lib.js";
import { ENV_VAR, LOCAL_ENV } from "../lib/remote-env.js";
import {
  admitSpawn,
  appendSkillCatalogue,
  buildChildArgv,
  buildChildEnv,
  childAncestry,
  childReplyKeys,
  childApproveFlag,
  childTrustDecisionSaved,
  buildHealthCheckTask,
  agentNameRejection,
  childNameRejection,
  childFallbackChain,
  DONE_TOOL_NAME,
  extractRunResult,
  normalizeChildCwd,
  pickSessionName,
  projectLayerNotices,
  herdrAgentName,
  makeRunId,
  formatLineage,
  discoverSkills,
  lineageRejection,
  spawnableAgents,
  parseLineage,
  readReports,
  readRunRecordFromDisk,
  rootsForRun,
  REPORT_TOOL_NAME,
  resolveChildEnvironment,
  selectSkills,
  skillEntriesFromPi,
  SKILLS_WILDCARD,
  TODO_TOOL_NAME,
} from "./lib.js";
import { endedCleanly } from "./child-done.js";
import { classifyExecFailure, errorPayload, paneRectFrom, probeFromCall, splitArgs, waitArgs, type HerdrCall } from "./herdr.js";
import factory, { createTerminalResultCache, interruptRun, launchAttempt, type Launcher } from "./index.js";
import { createPromptReadiness, isAgentPromptReady, PROMPT_READINESS_TIMEOUT_MS, type PromptReadinessFactory } from "./prompt-readiness.js";
import type { HerdrEvent, HerdrSocket, SocketReply } from "./herdr-socket.js";
import { completionSignal, type RunObservation } from "./run-lifecycle.js";
import {
  ANCESTRY_ENV,
  ancestorLabel,
  asRunRecord,
  exitPath,
  formatExitSidecar,
  encodePaneNotice,
  PANE_NOTICE_PREFIX,
  PLAN_POINTER_PREFIX,
  type PlanPointer,
  formatPlanPointer,
  parseIncomingNotice,
  planBodyHash,
  readPlanPointerReport,
  formatNotice,
  formatReportLine,
  EVIDENCE_TAIL_BYTES,
  hasExitSidecar,
  hasRunId,
  isRunRecord,
  isRunStatus,
  RUN_STATUSES,
  isSessionFileFor,
  metaPath,
  parseNotice,
  parseAncestry,
  parseReportLine,
  reportsPath,
  formatAncestry,
  runDir,
  runsDir,
  hasResultBlock,
  qualifiesAsAnswer,
  SUBSTANTIAL_ANSWER_CHARS,
  visibleTextOf,
  qualifiesAsSalvage,
  requiresResultBlock,
  systemPromptPath,
  type RunRecord,
  REPLY_KEYS_ENV,
  parseReplyKeys,
} from "./rundir.js";

// symlinkSync is denied on Windows without Developer Mode: probe it once so the
// symlink tests skip, instead of failing with EPERM the platform controls.
const CAN_SYMLINK = (() => {
  try {
    const d = mkdtempSync(join(tmpdir(), "sh-sym-"));
    symlinkSync(d, join(d, "l"));
    return true;
  } catch {
    return false;
  }
})();

// ---------------------------------------------------------------------------
// makeRunId
// ---------------------------------------------------------------------------

describe("makeRunId", () => {
  test("matches the advertised sub-<8hex> shape", () => {
    expect(makeRunId()).toMatch(/^sub-[0-9a-f]{8}$/);
  });

  test("produces distinct ids", () => {
    const ids = new Set(Array.from({ length: 500 }, () => makeRunId()));
    expect(ids.size).toBeGreaterThan(400);
  });
});

// ---------------------------------------------------------------------------
// buildChildArgv
// ---------------------------------------------------------------------------

describe("buildChildArgv", () => {
  const base = {
    childDonePath: "/abs/child-done.ts",
    runDir: "/abs/runs/sub-0001",
    runId: "sub-0001",
  };

  test("always carries the done extension, session dir and session id", () => {
    const argv = buildChildArgv(base);
    expect(argv.slice(0, 6)).toEqual(["-e", base.childDonePath, "--session-dir", base.runDir, "--session-id", base.runId]);
  });

  test("appends the done, report and todo tools to a declared tool allowlist", () => {
    const argv = buildChildArgv({ ...base, tools: ["read", "grep"] });
    expect(argv).toContain("--tools");
    const tools = argv[argv.indexOf("--tools") + 1];
    expect(tools).toBe(`read,grep,${DONE_TOOL_NAME},${REPORT_TOOL_NAME},${TODO_TOOL_NAME}`);
  });

  test("does not duplicate the handshake or todo tools if an agent file already declares them", () => {
    const argv = buildChildArgv({ ...base, tools: [TODO_TOOL_NAME, DONE_TOOL_NAME, REPORT_TOOL_NAME] });
    expect(argv[argv.indexOf("--tools") + 1]).toBe(`${TODO_TOOL_NAME},${DONE_TOOL_NAME},${REPORT_TOOL_NAME}`);
  });

  test("every repository agent with an explicit allowlist gets todo", async () => {
    for (const agent of await discoverAgents(agentsDir())) {
      if (!agent.tools || agent.tools.length === 0) continue;
      const argv = buildChildArgv({ ...base, tools: agent.tools });
      expect(argv[argv.indexOf("--tools") + 1]!.split(",")).toContain(TODO_TOOL_NAME);
    }
  });

  test("omits --tools for an all-tools agent", () => {
    const argv = buildChildArgv(base);
    expect(argv).not.toContain("--tools");
  });

  test("always launches on the router, and never a positional task", () => {
    const argv = buildChildArgv({
      ...base,
      systemPromptPath: "/abs/runs/sub-0001/system-prompt.md",
    });
    expect(argv).toContain("--model");
    expect(argv).toContain(FALLBACK_MODEL_REF);
    expect(argv).toContain("--append-system-prompt");
    expect(argv[argv.length - 1]).toBe("/abs/runs/sub-0001/system-prompt.md");
  });

  test("projectApprove 'approve' emits --approve and never --no-approve", () => {
    const argv = buildChildArgv({ ...base, projectApprove: "approve" });
    expect(argv).toContain("--approve");
    expect(argv).not.toContain("--no-approve");
  });

  test("projectApprove 'no-approve' emits --no-approve and never --approve", () => {
    const argv = buildChildArgv({ ...base, projectApprove: "no-approve" });
    expect(argv).toContain("--no-approve");
    expect(argv).not.toContain("--approve");
  });

  test("projectApprove undefined emits neither trust flag", () => {
    const argv = buildChildArgv(base);
    expect(argv).not.toContain("--approve");
    expect(argv).not.toContain("--no-approve");
  });
  // A cross-cwd record: `childApproveFlag` sees a different `.pi`, so no flag
  // crosses, and the argv must carry neither trust flag at the argv level.
  test("a cross-cwd record launches with neither trust flag", () => {
    const flag = childApproveFlag({ childCwd: "/other", projectDir: "/x/.pi", projectTrusted: true });
    expect(flag).toBeUndefined();
    const argv = buildChildArgv({ ...base, projectApprove: flag });
    expect(argv).not.toContain("--approve");
    expect(argv).not.toContain("--no-approve");
  });

  // A cross-cwd record whose cwd is trust-requiring with no saved decision:
  // `childApproveFlag` now crosses `no-approve`, and the argv must carry it.
  test("a foreign cwd, trust required, unsaved — launches with --no-approve", () => {
    const flag = childApproveFlag({ childCwd: "/other", projectDir: "/x/.pi", projectTrusted: true, childTrustRequired: true, childTrustSaved: false });
    expect(flag).toBe("no-approve");
    const argv = buildChildArgv({ ...base, projectApprove: flag });
    expect(argv).toContain("--no-approve");
    expect(argv).not.toContain("--approve");
  });
});

describe("rootsForRun", () => {
  const profile = "/home/u/.pi/agent";

  test("a record without `projectTrusted` is NOT a trust grant", () => {
    const r = rootsForRun({ cwd: "/work/repo", projectDir: "/work/repo/.pi" }, profile);
    expect(r).toEqual(resourceRoots({ profileDir: profile, cwd: "/work/repo", projectTrusted: false }));
  });

  test("projectTrusted:false re-derives profile-only roots at the granted dir", () => {
    const r = rootsForRun({ cwd: "/work/repo", projectDir: "/work/repo/.pi", projectTrusted: false }, profile);
    expect(r).toEqual(resourceRoots({ profileDir: profile, cwd: "/work/repo", projectTrusted: false }));
  });

  test("the granted dir, not the admission cwd, is the root", () => {
    // A native absolute fixture root: resourceRoots resolves the .pi dir
    // against the current drive on win32, which a "/x/.pi" literal can never
    // match. The expected value is the same join() the product uses.
    const granted = join(tmpdir(), "herdr-granted");
    const r = rootsForRun({ cwd: "/other", projectDir: join(granted, ".pi"), projectTrusted: true }, profile);
    expect(r.projectDir).toBe(join(granted, ".pi"));
  });

  test("a non-string projectDir is hostile: profile-only at the admission cwd", () => {
    const r = rootsForRun({ cwd: "/other", projectDir: 42 }, profile);
    expect(r).toEqual(resourceRoots({ profileDir: profile, cwd: "/other", projectTrusted: false }));
  });

  test("a non-string cwd is hostile too: profile-only, no throw", () => {
    // The health-check path reads target.cwd from a hostile meta.json; a
    // non-string must degrade, not escape into wake-note composition.
    const r = rootsForRun({ cwd: 42 as unknown as string, projectDir: 42 }, profile);
    expect(r).toEqual(resourceRoots({ profileDir: profile, cwd: 42 as unknown as string, projectTrusted: false }));
  });
});
describe("projectLayerNotices", () => {
  type Shadow = { name: string; winner: string; loser: string; loserSkill?: string };
  const base = {
    hasProjectAgentFiles: false,
    projectTrusted: false,
    isProjectTrusted: false,
    hasTrustRequiring: false,
    shadowed: [] as Shadow[],
  };

  test("agents-only trust-bypass: exactly one notice, pointing at settings.json", () => {
    // Trust exists (nothing to trust — agents-only), so the notice is the
    // "add a settings.json" wording, not the "approve the prompt" one.
    const out = projectLayerNotices({ ...base, hasProjectAgentFiles: true, isProjectTrusted: true, hasTrustRequiring: false });
    expect(out).toHaveLength(1);
    const agentsOnlyMsg = out[0]!;
    expect(agentsOnlyMsg).toBe(
      "Project `.pi/agents/` ignored: the project has no trust-requiring resource (settings.json, mcp.json, extensions/, skills/, …), so pi shows no trust prompt. Add a `.pi/settings.json` (even an empty {}), then approve the prompt on next start or run with `--approve`."
    );
    // The old ending promised `--approve` works while nothing trust-requiring
    // exists — it cannot, so the string must not carry that promise again.
    expect(agentsOnlyMsg).not.toMatch(/— or pass --approve/);
  });

  test("untrusted project with resources: one notice naming --approve", () => {
    const out = projectLayerNotices({ ...base, hasProjectAgentFiles: true, hasTrustRequiring: true });
    expect(out).toHaveLength(1);
    expect(out[0]).toBe(
      "Project `.pi/agents/` ignored: this project is not trusted. Run with `--approve`, or approve the trust prompt on next start (a saved 'do not trust' decision suppresses it)."
    );
  });

  test("a loaded, trusted layer is silent", () => {
    const out = projectLayerNotices({ ...base, hasProjectAgentFiles: true, projectTrusted: true, isProjectTrusted: true, hasTrustRequiring: true });
    expect(out).toEqual([]);
  });

  test("six shadowed names: the first five are named, the sixth counted", () => {
    const shadowed = Array.from({ length: 6 }, (_, i) => ({ name: `a${i}`, winner: "project", loser: "profile" }));
    const out = projectLayerNotices({ ...base, shadowed });
    expect(out).toHaveLength(1);
    for (let i = 0; i < 5; i++) expect(out[0]).toContain(`a${i}`);
    expect(out[0]).not.toContain("a5");
    expect(out[0]).toContain("(+1 more)");
  });

  test("a profile-vs-profile-skill collision is NOT reported", () => {
    const shadowed: Shadow[] = [{ name: "worker", winner: "profile", loser: "profile", loserSkill: "x" }];
    const out = projectLayerNotices({ ...base, shadowed });
    expect(out).toEqual([]);
  });

  test("a project loser IS reported", () => {
    const shadowed: Shadow[] = [{ name: "worker", winner: "profile", loser: "project" }];
    const out = projectLayerNotices({ ...base, shadowed });
    expect(out).toHaveLength(1);
    expect(out[0]).toContain("worker");
  });

  test("nothing to say: no files, no shadows, an empty list", () => {
    expect(projectLayerNotices({ ...base })).toEqual([]);
  });
});

describe("childApproveFlag", () => {
  test("same .pi and trusted → 'approve'", () => {
    expect(childApproveFlag({ childCwd: "/r", projectDir: "/r/.pi", projectTrusted: true })).toBe("approve");
  });

  test("same .pi and untrusted → 'no-approve'", () => {
    expect(childApproveFlag({ childCwd: "/r", projectDir: "/r/.pi", projectTrusted: false })).toBe("no-approve");
  });

  test("a different child cwd shares no .pi → undefined", () => {
    expect(childApproveFlag({ childCwd: "/other", projectDir: "/r/.pi", projectTrusted: true })).toBeUndefined();
  });

  test("foreign cwd + trust required + unsaved → 'no-approve'", () => {
    expect(childApproveFlag({ childCwd: "/other", projectDir: "/x/.pi", projectTrusted: true, childTrustRequired: true, childTrustSaved: false })).toBe("no-approve");
    // No project layer at all — same rule, the foreign path.
    expect(childApproveFlag({ childCwd: "/other", projectDir: undefined, projectTrusted: true, childTrustRequired: true, childTrustSaved: false })).toBe("no-approve");
  });

  test("foreign cwd + trust required + a saved decision (either way) → undefined — never override a human", () => {
    expect(childApproveFlag({ childCwd: "/other", projectDir: "/x/.pi", projectTrusted: true, childTrustRequired: true, childTrustSaved: true })).toBeUndefined();
  });

  test("foreign cwd, nothing trust-requiring → undefined", () => {
    expect(childApproveFlag({ childCwd: "/other", projectDir: "/x/.pi", projectTrusted: true, childTrustRequired: false, childTrustSaved: false })).toBeUndefined();
  });

  test("never 'approve' for a foreign cwd, trusted or not", () => {
    expect(childApproveFlag({ childCwd: "/other", projectDir: "/x/.pi", projectTrusted: false, childTrustRequired: true, childTrustSaved: false })).toBe("no-approve");
  });
  test("no project dir → undefined, trusted or not", () => {
    expect(childApproveFlag({ childCwd: "/r", projectDir: undefined, projectTrusted: true })).toBeUndefined();
    expect(childApproveFlag({ childCwd: "/r", projectDir: undefined, projectTrusted: false })).toBeUndefined();
  });

  test("resolve-identity: redundant path components of the same .pi still match", () => {
    expect(childApproveFlag({ childCwd: "/r/.", projectDir: "/r/.pi", projectTrusted: true })).toBe("approve");
  });

  // Skipped where symlinkSync is denied — Windows without Developer Mode
  // refuses it with EPERM, which is the platform's doing, not the product's.
  test.skipIf(!CAN_SYMLINK)("realpath identity: a symlinked spelling of the same .pi still matches", () => {
    // The child's cwd is an alias for the granted dir's parent: the `.pi`
    // the child sees is the same dir the trust grant was made for, so the
    // flag must cross.
    const tmp = mkdtempSync(join(tmpdir(), "sub-approve-symlink-"));
    const real = join(tmp, "repo");
    mkdirSync(join(real, ".pi"), { recursive: true });
    const alias = join(tmp, "alias");
    symlinkSync(real, alias);
    expect(childApproveFlag({ childCwd: alias, projectDir: join(real, ".pi"), projectTrusted: true })).toBe("approve");
    expect(childApproveFlag({ childCwd: alias, projectDir: join(alias, ".pi"), projectTrusted: false })).toBe("no-approve");
  });
});
describe("childTrustDecisionSaved", () => {
  test("a stored decision (true or false) counts as saved; null does not", () => {
    expect(childTrustDecisionSaved(() => true)).toBe(true);
    expect(childTrustDecisionSaved(() => false)).toBe(true);
    expect(childTrustDecisionSaved(() => null)).toBe(false);
  });

  test("a throwing lookup fails CLOSED: no saved decision, and it never throws", () => {
    // A malformed trust.json or a contended store lock must not abort the
    // launch (the child pane is already open by now) and must not read as
    // "saved", which would send a foreign child out with no flag at all.
    expect(childTrustDecisionSaved(() => {
      throw new Error("Failed to read trust store: Unexpected token");
    })).toBe(false);
    // And the flag that results for a trust-requiring foreign cwd is no-approve.
    expect(
      childApproveFlag({ childCwd: "/other", projectDir: undefined, projectTrusted: false, childTrustRequired: true, childTrustSaved: childTrustDecisionSaved(() => { throw new Error("ELOCKED"); }) }),
    ).toBe("no-approve");
  });
});

// ---------------------------------------------------------------------------
// extractRunResult
// ---------------------------------------------------------------------------

describe("extractRunResult", () => {
  test("extracts the last assistant text from a pi session JSONL", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sub-herdr-test-"));
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sub-0002", cwd: "/tmp" }),
      JSON.stringify({
        type: "message",
        message: { role: "user", content: [{ type: "text", text: "do it" }] },
      }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "first answer" }],
          stopReason: "toolUse",
        },
      }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "\nfinal answer" }],
          stopReason: "stop",
        },
      }),
    ];
    // pi mints the timestamp prefix itself: <ts>_<sessionId>.jsonl
    writeFileSync(join(dir, "2026-09-20T12-00-00-000Z_sub-0002.jsonl"), lines.join("\n"));

    const r = await extractRunResult(dir, "sub-0002");
    expect(r.found).toBe(true);
    expect(r.answered).toBe(true);
    expect(r.text).toBe("final answer");
    expect(r.stopReason).toBe("stop");
    expect(r.sessionFile).toBe(join(dir, "2026-09-20T12-00-00-000Z_sub-0002.jsonl"));
  });

  test("a resumed run dir with two session files reads the NEWEST — the same rule kanban/runs.ts uses", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sub-herdr-test-"));
    const entry = (text: string) =>
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" },
      });
    writeFileSync(join(dir, "2026-09-20T12-00-00-000Z_sub-0007.jsonl"), `${entry("old transcript")}\n`);
    writeFileSync(join(dir, "2026-09-20T13-00-00-000Z_sub-0007.jsonl"), `${entry("new transcript")}\n`);

    const r = await extractRunResult(dir, "sub-0007");
    expect(r.found).toBe(true);
    expect(r.text).toBe("new transcript");
    expect(r.sessionFile).toBe(join(dir, "2026-09-20T13-00-00-000Z_sub-0007.jsonl"));
  });

  test("extractRunResult carries the final todo counts from the same transcript", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sub-herdr-test-"));
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sub-0009" }),
      JSON.stringify({
        type: "message",
        message: {
          role: "toolResult",
          toolName: "todo",
          details: {
            state: {
              items: [
                { id: "t1", text: "a", status: "done" },
                { id: "t2", text: "b", status: "done" },
                { id: "t3", text: "c", status: "in_progress" },
              ],
              nextId: 4,
            },
          },
        },
      }),
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "<result>\n## Map\n</result>" }], stopReason: "stop" },
      }),
    ];
    writeFileSync(join(dir, "2026-09-20T12-00-00-000Z_sub-0009.jsonl"), `${lines.join("\n")}\n`);

    const r = await extractRunResult(dir, "sub-0009");
    expect(r.answered).toBe(true);
    expect(r.todos).toEqual({ total: 3, done: 2, inProgress: 1, blocked: 0, pending: 0 });
  });

  test("the sidecar-settled transcript wins over a newer post-completion resume", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sub-herdr-test-"));
    const entry = (text: string) =>
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" },
      });
    const settledName = "2026-09-20T12-00-00-000Z_sub-0008.jsonl";
    writeFileSync(join(dir, settledName), `${entry("the run's answer")}\n`);
    writeFileSync(join(dir, `${settledName}.exit`), "");
    writeFileSync(join(dir, "2026-09-25T09-00-00-000Z_sub-0008.jsonl"), `${entry("resume chatter")}\n`);

    const r = await extractRunResult(dir, "sub-0008");
    expect(r.found).toBe(true);
    expect(r.answered).toBe(true);
    expect(r.text).toBe("the run's answer");
    expect(r.sessionFile).toBe(join(dir, settledName));
  });

  test("the todo walk is wired: a malformed newest snapshot falls back to the older valid one", async () => {
    // The walk's full contract is `latestTodoCounts`' (lib/todo.test.ts); this
    // pins only that extractRunResult reads it off the same transcript.
    const dir = mkdtempSync(join(tmpdir(), "sub-herdr-test-"));
    const todo = (items: unknown) =>
      JSON.stringify({
        type: "message",
        message: { role: "toolResult", toolName: "todo", details: { state: { items, nextId: 9 } } },
      });
    const lines = [
      todo([{ id: "t1", text: "a", status: "done" }, { id: "t2", text: "b", status: "blocked" }]),
      todo("not-an-array"), // newest todo: malformed, must be skipped
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "<result>done</result>" }], stopReason: "stop" },
      }),
    ];
    writeFileSync(join(dir, "2026-09-20T12-00-00-000Z_sub-0021.jsonl"), `${lines.join("\n")}\n`);

    const r = await extractRunResult(dir, "sub-0021");
    expect(r.answered).toBe(true);
    expect(r.todos).toEqual({ total: 2, done: 1, inProgress: 0, blocked: 1, pending: 0 });
  });

  test("reports found-but-unanswered when the session has no assistant text", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sub-herdr-test-"));
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sub-0003" }),
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "thinking", thinking: "only thinking" }], stopReason: "stop" },
      }),
    ];
    writeFileSync(join(dir, "2026-09-20T12-00-00-000Z_sub-0003.jsonl"), lines.join("\n"));

    const r = await extractRunResult(dir, "sub-0003");
    expect(r.found).toBe(true);
    expect(r.answered).toBe(false);
    expect(r.text).toBe("");
  });

  test("tolerates a partial final line (run still writing)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sub-herdr-test-"));
    const complete = JSON.stringify({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" },
    });
    writeFileSync(join(dir, "x_sub-0004.jsonl"), `${complete}\n{"type":"mess`);
    const r = await extractRunResult(dir, "sub-0004");
    expect(r.answered).toBe(true);
    expect(r.text).toBe("ok");
  });
  test("returns not-found for a missing dir and a foreign session id", async () => {
    expect((await extractRunResult(join(tmpdir(), "does-not-exist"), "sub-0005")).found).toBe(false);
    const dir = mkdtempSync(join(tmpdir(), "sub-herdr-test-"));
    writeFileSync(join(dir, "2026-09-20T12-00-00-000Z_sub-9999.jsonl"), "[]");
    expect((await extractRunResult(dir, "sub-0006")).found).toBe(false);
  });

  test("prefers the answer over the closing remark after subagent_done", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sub-herdr-test-"));
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sub-0007" }),
      JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "task" }] } }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Here is my answer" },
            { type: "toolCall", id: "call_1", name: "subagent_done", arguments: {} },
          ],
          stopReason: "toolUse",
        },
      }),
      JSON.stringify({
        type: "message",
        message: { role: "toolResult", toolCallId: "call_1", toolName: "subagent_done", content: [{ type: "text", text: "ok" }] },
      }),
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "Done." }], stopReason: "stop" },
      }),
    ];
    writeFileSync(join(dir, "x_sub-0007.jsonl"), lines.join("\n"));
    const r = await extractRunResult(dir, "sub-0007");
    expect(r.answered).toBe(true);
    expect(r.text).toBe("Here is my answer");
  });

  test("recovers a visible answer written after a refused subagent_done", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sub-herdr-test-"));
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sub-0131" }),
      JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "task" }] } }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "call_refused", name: "subagent_done", arguments: {} }],
          stopReason: "toolUse",
        },
      }),
      JSON.stringify({
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "call_refused",
          toolName: "subagent_done",
          isError: true,
          content: [{ type: "text", text: "completion refused" }],
          details: { kind: "answer-refusal", attemptsLeft: 1 },
        },
      }),
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "the recovered answer after refusal" }], stopReason: "stop" },
      }),
    ];
    writeFileSync(join(dir, "x_sub-0131.jsonl"), lines.join("\n"));
    const r = await extractRunResult(dir, "sub-0131");
    expect(r.found).toBe(true);
    expect(r.answered).toBe(true);
    expect(r.text).toBe("the recovered answer after refusal");
    expect(r.stopReason).toBe("stop");
    expect(r.salvagedFrom).toBeUndefined();
  });

  test("leaves a refused subagent_done unanswered when no visible answer follows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sub-herdr-test-"));
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sub-0132" }),
      JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "task" }] } }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "call_refused", name: "subagent_done", arguments: {} }],
          stopReason: "toolUse",
        },
      }),
      JSON.stringify({
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "call_refused",
          toolName: "subagent_done",
          isError: true,
          content: [{ type: "text", text: "completion refused" }],
          details: { kind: "answer-refusal", attemptsLeft: 1 },
        },
      }),
    ];
    writeFileSync(join(dir, "x_sub-0132.jsonl"), lines.join("\n"));
    const r = await extractRunResult(dir, "sub-0132");
    expect(r.found).toBe(true);
    expect(r.answered).toBe(false);
    expect(r.text).toBe("");
  });

  test("keeps the answer before a successful subagent_done even when a later qualifying message exists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sub-herdr-test-"));
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sub-0133" }),
      JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "task" }] } }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "the answer before done" },
            { type: "toolCall", id: "call_ok", name: "subagent_done", arguments: {} },
          ],
          stopReason: "toolUse",
        },
      }),
      JSON.stringify({
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "call_ok",
          toolName: "subagent_done",
          isError: false,
          content: [{ type: "text", text: "ok" }],
          details: {},
        },
      }),
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "later qualifying message" }], stopReason: "stop" },
      }),
    ];
    writeFileSync(join(dir, "x_sub-0133.jsonl"), lines.join("\n"));
    const r = await extractRunResult(dir, "sub-0133");
    expect(r.found).toBe(true);
    expect(r.answered).toBe(true);
    expect(r.text).toBe("the answer before done");
    expect(r.stopReason).toBe("toolUse");
  });

  // Widening guards: only a `details.kind: "answer-refusal"` failure with a
  // finite numeric `attemptsLeft`, keyed to the done call, may move the
  // boundary past `doneIdx` — and only when no qualifying answer already
  // sits at or before `doneIdx`. Card-only, pending and paused refusals
  // must never widen, or a short closing remark shadows a real answer.
  describe("refused-done widening guards", () => {
    const textEntry = (text: string, stopReason = "stop") =>
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text }], stopReason },
      });
    const doneCallEntry = (id = "call_refused", text?: string) =>
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [
            ...(text !== undefined ? [{ type: "text", text }] : []),
            { type: "toolCall", id, name: "subagent_done", arguments: {} },
          ],
          stopReason: "toolUse",
        },
      });
    const refusalEntry = (opts: {
      id?: string;
      toolName?: string;
      isError?: boolean;
      details?: unknown;
    }) =>
      JSON.stringify({
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: opts.id ?? "call_refused",
          toolName: opts.toolName ?? "subagent_done",
          isError: opts.isError ?? true,
          content: [{ type: "text", text: "completion refused" }],
          details: opts.details,
        },
      });
    const runWith = async (runId: string, lines: string[], resultPrompt = false) => {
      const dir = mkdtempSync(join(tmpdir(), "sub-herdr-test-"));
      if (resultPrompt) {
        writeFileSync(systemPromptPath(dir), "You map codebases.\n\nOnly what is inside `<result>` reaches the orchestrator.");
      }
      writeFileSync(
        join(dir, `x_${runId}.jsonl`),
        [JSON.stringify({ type: "session", version: 3, id: runId }), ...lines].join("\n"),
      );
      return extractRunResult(dir, runId);
    };

    test("no attemptsLeft: an answer-refusal kind alone does not widen", async () => {
      const r = await runWith("sub-0134", [
        doneCallEntry(),
        refusalEntry({ details: { kind: "answer-refusal" } }),
        textEntry("<result>the post-refusal answer</result>"),
      ], true);
      expect(r.answered).toBe(false);
      expect(r.text).toBe("");
    });

    test("mismatched toolCallId does not widen", async () => {
      const r = await runWith("sub-0135", [
        doneCallEntry(),
        refusalEntry({ id: "call_other", details: { kind: "answer-refusal", attemptsLeft: 1 } }),
        textEntry("<result>the post-refusal answer</result>"),
      ], true);
      expect(r.answered).toBe(false);
      expect(r.text).toBe("");
    });

    test("mismatched toolName does not widen", async () => {
      const r = await runWith("sub-0136", [
        doneCallEntry(),
        refusalEntry({ toolName: "other_tool", details: { kind: "answer-refusal", attemptsLeft: 1 } }),
        textEntry("<result>the post-refusal answer</result>"),
      ], true);
      expect(r.answered).toBe(false);
      expect(r.text).toBe("");
    });

    test("attemptsLeft without the answer-refusal kind does not widen", async () => {
      const r = await runWith("sub-0137", [
        doneCallEntry(),
        refusalEntry({ details: { attemptsLeft: 1 } }),
        textEntry("<result>the post-refusal answer</result>"),
      ], true);
      expect(r.answered).toBe(false);
      expect(r.text).toBe("");
    });

    test("a non-error result does not widen", async () => {
      const r = await runWith("sub-0138", [
        doneCallEntry(),
        refusalEntry({ isError: false, details: { kind: "answer-refusal", attemptsLeft: 1 } }),
        textEntry("<result>the post-refusal answer</result>"),
      ], true);
      expect(r.answered).toBe(false);
      expect(r.text).toBe("");
    });

    test("a card-only refusal with attemptsLeft keeps the pre-refusal answer", async () => {
      const r = await runWith("sub-0139", [
        doneCallEntry("call_refused", "the real answer before done"),
        refusalEntry({ details: { kind: "card-refusal", attemptsLeft: 1 } }),
        textEntry("Done."),
      ]);
      expect(r.found).toBe(true);
      expect(r.answered).toBe(true);
      expect(r.text).toBe("the real answer before done");
      expect(r.stopReason).toBe("toolUse");
      expect(r.salvagedFrom).toBeUndefined();
    });

    test("a card-only refusal with multiple post-refusal entries keeps the pre-refusal answer", async () => {
      const r = await runWith("sub-0140", [
        doneCallEntry("call_refused", "the real answer before done"),
        refusalEntry({ details: { kind: "card-refusal", attemptsLeft: 1 } }),
        textEntry("a later qualifying message"),
        textEntry("Done."),
      ]);
      expect(r.text).toBe("the real answer before done");
      expect(r.stopReason).toBe("toolUse");
      expect(r.salvagedFrom).toBeUndefined();
    });

    test("an answer-refusal does not widen past a qualifying answer already on the done call", async () => {
      // The kind/finite-attemptsLeft checks all pass here, so only
      // `hasQualifyingAtOrBeforeDone` keeps the boundary at `doneIdx`:
      // deleting that guard would widen to the trailing "Done." (which
      // qualifies as salvage under this non-result prompt) and shadow the
      // pre-done answer. The card-only tests above cannot catch that, as
      // their kind is rejected before the guard is ever consulted.
      const r = await runWith("sub-0142", [
        doneCallEntry("call_refused", "the real answer before done"),
        refusalEntry({ details: { kind: "answer-refusal", attemptsLeft: 1 } }),
        textEntry("Done."),
      ]);
      expect(r.found).toBe(true);
      expect(r.answered).toBe(true);
      expect(r.text).toBe("the real answer before done");
      expect(r.stopReason).toBe("toolUse");
      expect(r.salvagedFrom).toBeUndefined();
    });

    test("an answer-refusal recovers the post-refusal answer over a trailing short remark", async () => {
      const r = await runWith("sub-0141", [
        doneCallEntry(),
        refusalEntry({ details: { kind: "answer-refusal", attemptsLeft: 1 } }),
        textEntry("<result>the recovered answer after refusal</result>"),
        textEntry("Done."),
      ], true);
      expect(r.answered).toBe(true);
      expect(r.text).toBe("<result>the recovered answer after refusal</result>");
      expect(r.stopReason).toBe("stop");
      expect(r.salvagedFrom).toBeUndefined();
    });

    test("a held done recovers the final answer written after the reply, over a trailing remark", async () => {
      // Held-done -> reply -> clean end: the child called subagent_done while a
      // reply-wait was active, got the authorized reply, wrote its final
      // answer, and ended the turn without another subagent_done. The held
      // result is a non-success boundary, so the answer after it must win.
      const r = await runWith("sub-0143", [
        doneCallEntry(),
        refusalEntry({ details: { kind: "held", hold: "reply-wait" } }),
        textEntry("<result>the final answer after the reply</result>"),
        textEntry("Done."),
      ], true);
      expect(r.answered).toBe(true);
      expect(r.text).toBe("<result>the final answer after the reply</result>");
      expect(r.stopReason).toBe("stop");
      expect(r.salvagedFrom).toBeUndefined();
    });

    test("a held done supersedes a qualifying answer already on the held call", async () => {
      // A held call is a deferral, not a refusal of a bad answer: the child
      // may have answered before the hold and still revise after the reply.
      // Unlike an answer-refusal, a held result must widen even when a
      // qualifying answer already sits at or before the held call.
      const r = await runWith("sub-0144", [
        doneCallEntry("call_held", "<result>the answer before the held call</result>"),
        refusalEntry({ id: "call_held", details: { kind: "held", hold: "reply-wait" } }),
        textEntry("<result>the revised answer after the reply</result>"),
      ], true);
      expect(r.answered).toBe(true);
      expect(r.text).toBe("<result>the revised answer after the reply</result>");
      expect(r.stopReason).toBe("stop");
      expect(r.salvagedFrom).toBeUndefined();
    });

    test("a non-error held result does not widen", async () => {
      const r = await runWith("sub-0145", [
        doneCallEntry(),
        refusalEntry({ isError: false, details: { kind: "held", hold: "reply-wait" } }),
        textEntry("<result>the post-held answer</result>"),
      ], true);
      expect(r.answered).toBe(false);
      expect(r.text).toBe("");
    });
  });

  // -------------------------------------------------------------------------
  // Salvage: the three ways a real run has stranded its answer.
  // Fixtures are modelled on recorded transcripts in agent/subagent-runs/.
  // -------------------------------------------------------------------------

  /** A run dir carrying a `<result>`-contract system prompt, like every fleet agent. */
  function runDirWithResultPrompt(): string {
    const dir = mkdtempSync(join(tmpdir(), "sub-herdr-test-"));
    writeFileSync(systemPromptPath(dir), "You map codebases.\n\nOnly what is inside `<result>` reaches the orchestrator.");
    return dir;
  }

  test("salvages the report from a fabricated argument on the done call (sub-c459, sub-e987)", async () => {
    const dir = runDirWithResultPrompt();
    const report = "<result>\n## Map\n- `index.ts:826` — tool registration\n</result>";
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sub-0101" }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "I have all the evidence I need. Compiling the recon report now." },
            // `subagent_done` takes no parameters, but typebox accepts extra
            // properties, so this call validated and the run was marked done.
            { type: "toolCall", id: "call_1", name: "subagent_done", arguments: { message: report } },
          ],
          stopReason: "toolUse",
        },
      }),
    ];
    writeFileSync(join(dir, "x_sub-0101.jsonl"), lines.join("\n"));

    const r = await extractRunResult(dir, "sub-0101");
    expect(r.answered).toBe(true);
    expect(r.text).toBe(report);
    expect(r.salvagedFrom).toBe("done-arguments");
  });

  test("prefers a qualifying visible answer over a tool argument that also has one", async () => {
    const dir = runDirWithResultPrompt();
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sub-0102" }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "<result>the visible one</result>" },
            { type: "toolCall", id: "call_1", name: "subagent_done", arguments: { message: "<result>the argument one</result>" } },
          ],
          stopReason: "toolUse",
        },
      }),
    ];
    writeFileSync(join(dir, "x_sub-0102.jsonl"), lines.join("\n"));

    const r = await extractRunResult(dir, "sub-0102");
    expect(r.text).toBe("<result>the visible one</result>");
    expect(r.salvagedFrom).toBeUndefined();
  });

  test("ignores a non-qualifying tool argument rather than reporting metadata as the answer", async () => {
    const dir = runDirWithResultPrompt();
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sub-0103" }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Writing the report." },
            { type: "toolCall", id: "call_1", name: "subagent_done", arguments: { reason: "finished", ok: true } },
          ],
          stopReason: "toolUse",
        },
      }),
    ];
    writeFileSync(join(dir, "x_sub-0103.jsonl"), lines.join("\n"));

    const r = await extractRunResult(dir, "sub-0103");
    // Not the metadata argument: the only thing left is the short visible line,
    // which is forwarded as explicitly non-conforming rather than as an answer.
    expect(r.text).toBe("Writing the report.");
    expect(r.salvagedFrom).toBe("non-conforming");
  });

  test("recovers an earlier qualifying answer when the done message is only filler (sub-835d, sub-e0fe)", async () => {
    const dir = runDirWithResultPrompt();
    const report = "<result>\n## Map\n- `lib.ts:493` — extractRunResult\n</result>";
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sub-0104" }),
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: report }], stopReason: "stop" },
      }),
      JSON.stringify({
        type: "message",
        message: { role: "user", content: [{ type: "text", text: "anything else?" }] },
      }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "<result>a second, better report</result>" },
            { type: "text", text: "All questions are answered. Compiling the final report." },
            { type: "toolCall", id: "call_1", name: "subagent_done", arguments: {} },
          ],
          stopReason: "toolUse",
        },
      }),
    ];
    writeFileSync(join(dir, "x_sub-0104.jsonl"), lines.join("\n"));

    const r = await extractRunResult(dir, "sub-0104");
    expect(r.answered).toBe(true);
    expect(r.text).toBe(report);
    expect(r.salvagedFrom).toBe("earlier-message");
  });

  test("never surfaces a <result> that exists only in thinking (sub-835d)", async () => {
    const dir = runDirWithResultPrompt();
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sub-0105" }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "<result>\n## Map\n- only in reasoning\n</result>" },
            { type: "text", text: "All questions are answered with verified line numbers." },
            { type: "toolCall", id: "call_1", name: "subagent_done", arguments: {} },
          ],
          stopReason: "toolUse",
        },
      }),
    ];
    writeFileSync(join(dir, "x_sub-0105.jsonl"), lines.join("\n"));

    const r = await extractRunResult(dir, "sub-0105");
    // The <result> in thinking is never surfaced. The visible filler is
    // forwarded only under the `non-conforming` label (see the dedicated test).
    expect(r.text).not.toContain("only in reasoning");
    expect(r.salvagedFrom).toBe("non-conforming");
  });

  test("a thinking-only clean turn end stays unanswered (sub-9bad)", async () => {
    const dir = runDirWithResultPrompt();
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sub-0106" }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "thinking", thinking: "Deletion test: delete → raw execFile resurfaces…" }],
          stopReason: "stop",
        },
      }),
    ];
    writeFileSync(join(dir, "x_sub-0106.jsonl"), lines.join("\n"));

    const r = await extractRunResult(dir, "sub-0106");
    expect(r.answered).toBe(false);
  });

  // -------------------------------------------------------------------------
  // No `subagent_done` call at all: the dominant real shape, and the one an
  // earlier draft of this function lost 47678 chars across 20 runs by missing.
  // Every fixture above happens to have a done call, which is exactly why the
  // suite stayed green through that regression.
  // -------------------------------------------------------------------------

  test("a clean turn end with a truncated report keeps it (sub-1a09, sub-c62b, sub-db10)", async () => {
    const dir = runDirWithResultPrompt();
    // Real shape: no done call, final assistant message holds 8-15 KB of report
    // whose closing tag never arrived. Measured: sub-c62b 14838, sub-1a09 10122.
    const report = `<result>\n## Map\n${"- `a.ts:1` — a mapped file, described at length.\n".repeat(30)}`;
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sub-0109" }),
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: report }], stopReason: "stop" },
      }),
    ];
    writeFileSync(join(dir, "x_sub-0109.jsonl"), lines.join("\n"));

    const r = await extractRunResult(dir, "sub-0109");
    expect(r.answered).toBe(true);
    expect(r.text).toBe(report.trim());
    expect(r.salvagedFrom).toBe("truncated-answer");
  });

  test("a trailing toolResult does not hide the final answer (sub-9ecd)", async () => {
    const dir = runDirWithResultPrompt();
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sub-0110" }),
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "<result>\nthe report\n</result>" }], stopReason: "stop" },
      }),
      // The last *entry* is not the last assistant message. Keying the search on
      // the final entry excluded the answer from every step.
      JSON.stringify({
        type: "message",
        message: { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "file bytes" }] },
      }),
    ];
    writeFileSync(join(dir, "x_sub-0110.jsonl"), lines.join("\n"));

    const r = await extractRunResult(dir, "sub-0110");
    expect(r.answered).toBe(true);
    expect(r.text).toBe("<result>\nthe report\n</result>");
    // A complete answer in the right place is not salvage, and must not be
    // labelled as suspect in the briefing.
    expect(r.salvagedFrom).toBeUndefined();
  });

  test("a complete later answer beats an earlier interim note (sub-7864)", async () => {
    const dir = runDirWithResultPrompt();
    const note = "Interim: ".padEnd(565, "x");
    const answer = `<result>\n## Findings\n${"- a verified fact.\n".repeat(40)}</result>`;
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sub-0111" }),
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: note }], stopReason: "stop" },
      }),
      JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "continue" }] } }),
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: answer }], stopReason: "stop" },
      }),
    ];
    writeFileSync(join(dir, "x_sub-0111.jsonl"), lines.join("\n"));

    const r = await extractRunResult(dir, "sub-0111");
    expect(r.answered).toBe(true);
    // The real answer, not the 565-char note that precedes it.
    expect(r.text).toBe(answer);
    expect(r.text.length).toBeGreaterThan(note.length);
  });

  test("a strict answer anywhere beats a merely-substantial one nearer the end", async () => {
    const dir = runDirWithResultPrompt();
    const complete = "<result>\nthe real report\n</result>";
    const substantial = "y".repeat(900);
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sub-0112" }),
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: complete }], stopReason: "stop" },
      }),
      JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "and?" }] } }),
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: substantial }], stopReason: "stop" },
      }),
    ];
    writeFileSync(join(dir, "x_sub-0112.jsonl"), lines.join("\n"));

    const r = await extractRunResult(dir, "sub-0112");
    expect(r.text).toBe(complete);
    expect(r.salvagedFrom).toBe("earlier-message");
  });

  test("a truncated visible report alongside a done call is still recovered", async () => {
    // The gate refuses this run twice and then lets it through, so the parent
    // must not then throw away the report the child did write.
    const dir = runDirWithResultPrompt();
    const report = `<result>\n## Map\n${"- `b.ts:2` — described at length.\n".repeat(30)}`;
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sub-0113" }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: report },
            { type: "toolCall", id: "call_1", name: "subagent_done", arguments: {} },
          ],
          stopReason: "toolUse",
        },
      }),
    ];
    writeFileSync(join(dir, "x_sub-0113.jsonl"), lines.join("\n"));

    const r = await extractRunResult(dir, "sub-0113");
    expect(r.answered).toBe(true);
    expect(r.text).toBe(report.trim());
    expect(r.salvagedFrom).toBe("truncated-answer");
  });

  test("salvage prefers a qualifying argument over the filler that carried it", async () => {
    // Thickens the done-arguments path, which a mutation audit found was held
    // by a single test.
    const dir = runDirWithResultPrompt();
    const report = `## 1. OVERVIEW\n${"Something substantial and specific.\n".repeat(20)}`;
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sub-0114" }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Writing it up." },
            { type: "toolCall", id: "call_1", name: "subagent_done", arguments: { report, note: "short" } },
          ],
          stopReason: "toolUse",
        },
      }),
    ];
    writeFileSync(join(dir, "x_sub-0114.jsonl"), lines.join("\n"));

    const r = await extractRunResult(dir, "sub-0114");
    expect(r.answered).toBe(true);
    // Not `message`, and not the short `note`: the substantial string wins.
    expect(r.text).toBe(report.trim());
    expect(r.salvagedFrom).toBe("done-arguments");
  });

  test("an unrelated tool call's arguments are never read as the answer", async () => {
    const dir = runDirWithResultPrompt();
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sub-0115" }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Reading." },
            // A big string argument on a DIFFERENT tool must not be salvaged.
            { type: "toolCall", id: "c1", name: "write", arguments: { content: "z".repeat(900) } },
          ],
          stopReason: "toolUse",
        },
      }),
      JSON.stringify({
        type: "message",
        message: { role: "toolResult", toolCallId: "c1", toolName: "write", content: [{ type: "text", text: "ok" }] },
      }),
    ];
    writeFileSync(join(dir, "x_sub-0115.jsonl"), lines.join("\n"));

    const r = await extractRunResult(dir, "sub-0115");
    expect(r.text).not.toContain("z".repeat(900));
    expect(r.salvagedFrom).toBe("non-conforming");
  });

  test("a filler-only run is forwarded but labelled NOT AN ANSWER, never dropped", async () => {
    // 13 of the 164 recorded runs produced only a progress line (20-294 chars).
    // The old code showed those *as the answer*, which is the bug; refusing them
    // outright would lose the three that carry partial findings. So: forwarded
    // with an honest label, which index.ts renders as "NOT AN ANSWER".
    const dir = runDirWithResultPrompt();
    const filler = "All questions are answered with verified line numbers. Compiling the final report.";
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sub-0116" }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "<result>the report, invisible to the orchestrator</result>" },
            { type: "text", text: filler },
          ],
          stopReason: "stop",
        },
      }),
    ];
    writeFileSync(join(dir, "x_sub-0116.jsonl"), lines.join("\n"));

    const r = await extractRunResult(dir, "sub-0116");
    expect(r.answered).toBe(true);
    expect(r.text).toBe(filler);
    expect(r.salvagedFrom).toBe("non-conforming");
    // The thinking content is still never surfaced.
    expect(r.text).not.toContain("invisible to the orchestrator");
  });

  test("a run with no visible text at all remains unanswered", async () => {
    const dir = runDirWithResultPrompt();
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sub-0117" }),
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "thinking", thinking: "only reasoning" }], stopReason: "stop" },
      }),
    ];
    writeFileSync(join(dir, "x_sub-0117.jsonl"), lines.join("\n"));

    const r = await extractRunResult(dir, "sub-0117");
    expect(r.answered).toBe(false);
    expect(r.text).toBe("");
    expect(r.salvagedFrom).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // The bounded tail: `EVIDENCE_TAIL_BYTES` is the cap the factory's reroute
  // evidence read passes in, so the salvage walk's behaviour under a cap is
  // this suite's business, not a guess. The cap is exercised here at small
  // sizes (500 / 300 bytes) so the fixtures stay small; that the factory
  // passes the real cap at all — and the cap's own value — are pinned by the
  // source-text test in the completion-predicate section below.
  // -------------------------------------------------------------------------

  test("a transcript larger than the tail cap answers from the cap's window", async () => {
    // The window must stand on its own: the answer sits at the very end of a
    // transcript whose head falls outside the cap, and the cap's cut lands
    // mid-line, so the first line of the window is torn.
    const dir = runDirWithResultPrompt();
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sub-0201" }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Filling the transcript: ".padEnd(600, "x") }],
          stopReason: "stop",
        },
      }),
      JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "continue" }] } }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "<result>\nthe answer\n</result>" }],
          stopReason: "stop",
        },
      }),
    ];
    const file = join(dir, "x_sub-0201.jsonl");
    writeFileSync(file, lines.join("\n"));
    const text = lines.join("\n");
    expect(text.length).toBeGreaterThan(500); // the cap is exercised
    // Pinned mid-line: the cut's byte is not a newline, so the first line of
    // the window is torn. Without this the test would pass even if the cap
    // happened to land on a line boundary, and the torn-line skip it claims to
    // exercise would go untested.
    expect(text[text.length - 500]).not.toBe("\n");

    // The torn first line of the window is skipped, not fatal: the clean
    // answer inside it is found.
    const r = await extractRunResult(dir, "sub-0201", 500);
    expect(r.answered).toBe(true);
    expect(r.text).toBe("<result>\nthe answer\n</result>");
    expect(r.salvagedFrom).toBeUndefined();
  });

  test("a completion boundary found inside the tail answers from the done arguments", async () => {
    // The done call itself must be findable in the window: its arguments
    // carry the answer, and the walk keys the salvage on the boundary.
    const dir = runDirWithResultPrompt();
    const report = "<result>\nthe report from arguments\n</result>";
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sub-0202" }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Working: ".padEnd(600, "y") }],
          stopReason: "stop",
        },
      }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Done." },
            { type: "toolCall", id: "call_1", name: "subagent_done", arguments: { message: report } },
          ],
          stopReason: "toolUse",
        },
      }),
    ];
    const file = join(dir, "x_sub-0202.jsonl");
    writeFileSync(file, lines.join("\n"));
    expect(statSync(file).size).toBeGreaterThan(500);

    const r = await extractRunResult(dir, "sub-0202", 500);
    expect(r.answered).toBe(true);
    expect(r.text).toBe(report);
    expect(r.salvagedFrom).toBe("done-arguments");
  });

  test("an answer whose head falls outside the window is not an answer at all", async () => {
    // The report is a single JSON line: a window shorter than it starts
    // mid-line, and the torn tail is skipped like any other torn line. So the
    // answer is not merely "not clean" — it is not an answer at all. This is
    // the shape where the sidecar, not the transcript, carries completion
    // past the cap (the predicate's `hasSidecar` short-circuit).
    const dir = runDirWithResultPrompt();
    const full = "<result>\n" + "line of report.\n".repeat(80);
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sub-0203" }),
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: full }], stopReason: "stop" },
      }),
    ];
    const file = join(dir, "x_sub-0203.jsonl");
    writeFileSync(file, lines.join("\n"));
    expect(statSync(file).size).toBeGreaterThan(300);

    const r = await extractRunResult(dir, "sub-0203", 300);
    expect(r.answered).toBe(false);
    expect(r.text).toBe("");
    expect(r.salvagedFrom).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // The completion predicate: spelled once in run-lifecycle.ts; the factory's
  // evidence read consumes the same rule, and the pin below keeps the
  // restatement from drifting back.
  // -------------------------------------------------------------------------

  test("completionSignal: the sidecar, or a clean transcript answer", () => {
    const clean = { answered: true, text: "x", salvagedFrom: undefined };
    const salvage = { answered: true, text: "y", salvagedFrom: "truncated-answer" };
    const silent = { answered: false, text: "", salvagedFrom: undefined };
    // The sidecar is the answer on its own.
    expect(completionSignal(true, silent)).toBe(true);
    // No sidecar: only a clean answer qualifies.
    expect(completionSignal(false, clean)).toBe(true);
    // A salvage proves the child produced text, not that it stopped.
    expect(completionSignal(false, salvage)).toBe(false);
    expect(completionSignal(false, silent)).toBe(false);
  });

  test("the lifecycle's completed() and the evidence read call the same predicate, bounded by the shared cap", () => {
    // The completion predicate is spelled once in run-lifecycle.ts. This pin
    // fails if either call site drifts back to restating the rule. The regexes
    // pin the rule — a one-line delegation, and the evidence read (now
    // `run-evidence.ts`, the read the factory's display arms and the reroute
    // proof share) passing the sidecar it checked itself (the local, `false` at
    // that point) — not the formatting (variable names, line layout), so a layout
    // change does not break the pin.
    const lifecycle = readFileSync(new URL("./run-lifecycle.ts", import.meta.url), "utf-8");
    const reader = readFileSync(new URL("./run-evidence.ts", import.meta.url), "utf-8");
    // `held`, `pending` and `paused` are optional: reviveNow passes one
    // post-extraction snapshot of every blocking input; other callers fall
    // back to the effect reads.
    expect(/const completed = \(rec: RunRecord, result: RunResult(?:, held\?: boolean)?(?:, pending\?: boolean)?(?:, paused\?: boolean)?\): boolean =>\s*completionSignal\(/.test(lifecycle)).toBe(true);
    expect(/completionSignal\(sidecar,/.test(reader)).toBe(true);
    // The wake path's evidence read is bounded: the reader passes the shared
    // cap as the tail argument. Without it `extractRunResult` reverts to a
    // whole-transcript read on the serialized flush path (the corpus max is
    // 7.90 MB) and every test in this suite would still pass — so the call
    // site is pinned, not just the predicate.
    // A trailing comma is allowed: the pin guards the ARGUMENT, not the formatting.
    expect(/extractRunResult\([\s\S]{0,60}?EVIDENCE_TAIL_BYTES\s*,?\s*\)/.test(reader)).toBe(true);
    // And the cap itself: defined, and at most 4 MB — the corpus max (7.90
    // MB, measured 2026-10-30) is what the bound keeps off the serialized
    // path, so a cap above 4 MB is a whole-file read in disguise.
    expect(EVIDENCE_TAIL_BYTES).toBeGreaterThan(0);
    expect(EVIDENCE_TAIL_BYTES).toBeLessThanOrEqual(4 * 1024 * 1024);
  });

  test("the wake path's proof memo stores positives only: the set sits under if (proof.finished)", () => {
    // The approved semantics of `parentProofMemo`, pinned against drift: a
    // `false` is a liveness inference that goes stale the moment the parent
    // exits, so it is computed, returned and not stored. Serving a cached
    // negative would silently delete a reroute note, so the only
    // `parentProofMemo.set` must sit under the `proof.finished` guard — a
    // refactor that caches every verdict (or moves the set) fails this pin.
    const proof = readFileSync(new URL("./parent-proof.ts", import.meta.url), "utf-8");
    // A block body is allowed: the pin guards the GUARD, not the formatting.
    expect(/if\s*\(proof\.finished\)\s*\{?\s*parentProofMemo\.set\(/.test(proof)).toBe(true);
    // "Only" is part of the pin: a second `.set(` caching every verdict
    // would pass the guard's regex, so the call count is pinned too.
    expect((proof.match(/parentProofMemo\.set\(/g) ?? []).length).toBe(1);
    // The move is real: the wake-path module no longer owns the memo, so the
    // pin above cannot drift back to a second copy there.
    const wakePath = readFileSync(new URL("./index.ts", import.meta.url), "utf-8");
    expect(wakePath).not.toContain("parentProofMemo");
  });

  test("an agent with no <result> contract is still answered by plain prose", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sub-herdr-test-"));
    writeFileSync(systemPromptPath(dir), "Record one journal observation and reply with its id.");
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sub-0107" }),
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "Recorded obs-0007." }], stopReason: "stop" },
      }),
    ];
    writeFileSync(join(dir, "x_sub-0107.jsonl"), lines.join("\n"));

    const r = await extractRunResult(dir, "sub-0107");
    expect(r.answered).toBe(true);
    expect(r.text).toBe("Recorded obs-0007.");
  });

  test("a run with no system-prompt.md keeps the pre-fix behaviour", async () => {
    // Historical runs predate the prompt file being required for extraction;
    // they must not regress to unanswered.
    const dir = mkdtempSync(join(tmpdir(), "sub-herdr-test-"));
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sub-0108" }),
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "plain answer" }], stopReason: "stop" },
      }),
    ];
    writeFileSync(join(dir, "x_sub-0108.jsonl"), lines.join("\n"));

    const r = await extractRunResult(dir, "sub-0108");
    expect(r.answered).toBe(true);
    expect(r.text).toBe("plain answer");
  });

});

// ---------------------------------------------------------------------------
// pickSessionName
// ---------------------------------------------------------------------------

describe("pickSessionName", () => {
  test("no transcript for the run yields undefined (foreign files ignored)", () => {
    expect(pickSessionName(["2026-09-20T12-00-00-000Z_sub-00bb.jsonl", "meta.json"], "sub-00aa")).toBeUndefined();
  });

  test("with nothing settled, the newest transcript wins (the run is live)", () => {
    expect(
      pickSessionName(
        ["2026-09-20T12-00-00-000Z_sub-00aa.jsonl", "2026-09-25T09-00-00-000Z_sub-00aa.jsonl"],
        "sub-00aa",
      ),
    ).toBe("2026-09-25T09-00-00-000Z_sub-00aa.jsonl");
  });

  test("a settled transcript beats a newer sidecar-less resume; the newest settled wins", () => {
    expect(
      pickSessionName(
        [
          "2026-09-20T12-00-00-000Z_sub-00aa.jsonl",
          "2026-09-20T12-00-00-000Z_sub-00aa.jsonl.exit",
          "2026-09-22T10-00-00-000Z_sub-00aa.jsonl",
          "2026-09-22T10-00-00-000Z_sub-00aa.jsonl.exit",
          "2026-09-25T09-00-00-000Z_sub-00aa.jsonl", // post-completion resume, no sidecar
        ],
        "sub-00aa",
      ),
    ).toBe("2026-09-22T10-00-00-000Z_sub-00aa.jsonl");
  });
});

// ---------------------------------------------------------------------------
// buildHealthCheckTask
// ---------------------------------------------------------------------------

describe("buildHealthCheckTask", () => {
  const target = { runId: "sub-aaaa", agent: "librarian", task: "Research the X API" };
  const dir = "/home/u/.pi/agent/subagent-runs/sub-aaaa";

  test("a stalled task carries the target's identity, the original task, and the watchdog detail", () => {
    const task = buildHealthCheckTask(target, dir, {
      kind: "stalled",
      detail: "phase=tool elapsedMs=600000 tool=bash",
    });
    expect(task).toContain("sub-aaaa");
    expect(task).toContain(dir);
    expect(task).toContain("librarian");
    expect(task).toContain("Research the X API");
    expect(task).toContain("stalled");
    expect(task).toContain("phase=tool elapsedMs=600000 tool=bash");
  });

  test("an ended-without-result task names the completion predicate and its verdict", () => {
    const task = buildHealthCheckTask(target, dir, { kind: "ended-without-result" });
    expect(task).toContain("sub-aaaa");
    expect(task).toContain(dir);
    expect(task).toContain("librarian");
    expect(task).toContain("Research the X API");
    expect(task).toContain("extractRunResult");
    expect(task).toContain("answered: false");
  });

  test("a multiline original task stays fully present, untruncated and un-reencoded", () => {
    const multi = "Line one\nLine two with a \"quoted\" word\n\tTabbed line";
    const task = buildHealthCheckTask({ ...target, task: multi }, dir, {
      kind: "stalled",
      detail: "phase=streaming elapsedMs=300000 charsGenerated=412",
    });
    expect(task).toContain(multi);
    expect(task).not.toContain("\\n");
    expect(task).toContain("phase=streaming elapsedMs=300000 charsGenerated=412");
  });
});

describe("buildChildEnv", () => {
  test("carries the run identity and the parent pane when known", () => {
    // The profile dir crosses with every child, so the var is isolated exactly
    // as the sibling tests do: set here, asserted forwarded, restored after.
    const prev = process.env[ENV_AGENT_DIR];
    const prevRemoteEnv = process.env[ENV_VAR];
    const prevRemoteCwd = process.env.PI_REMOTE_CWD;
    try {
      // The remote-environment vars cross too (see the environment tests
      // below), so clear them here: this exact-equality expectation is
      // about the run identity, not the ambient environment.
      delete process.env[ENV_VAR];
      delete process.env.PI_REMOTE_CWD;
      process.env[ENV_AGENT_DIR] = "/tmp/fakeprofile";
      const env = buildChildEnv({ runId: "sub-0008", agent: "worker" }, "w5:p1", "/runs/sub-0008");
      expect(env).toEqual({
        PI_SUBAGENT_RUN_ID: "sub-0008",
        PI_SUBAGENT_AGENT: "worker",
        PI_SUBAGENT_RUN_DIR: "/runs/sub-0008",
        PI_SUBAGENT_PARENT_PANE: "w5:p1",
        // The delegation-tree bound travels with every child (see lineageRejection).
        PI_SUBAGENT_LINEAGE: "worker",
        // And so does the profile dir — the child must resolve the same
        // profile its parent is running, whatever the ambient env says.
        [ENV_AGENT_DIR]: "/tmp/fakeprofile",
      });
    } finally {
      if (prev === undefined) delete process.env[ENV_AGENT_DIR];
      else process.env[ENV_AGENT_DIR] = prev;
      if (prevRemoteEnv === undefined) delete process.env[ENV_VAR];
      else process.env[ENV_VAR] = prevRemoteEnv;
      if (prevRemoteCwd === undefined) delete process.env.PI_REMOTE_CWD;
      else process.env.PI_REMOTE_CWD = prevRemoteCwd;
    }
  });

  test("the notice walker knobs cross only when explicitly set", () => {
    const prevTimeout = process.env.PI_SUBAGENT_WALK_TIMEOUT;
    const prevDelay = process.env.PI_SUBAGENT_WALK_RETRY_DELAY;
    try {
      delete process.env.PI_SUBAGENT_WALK_TIMEOUT;
      delete process.env.PI_SUBAGENT_WALK_RETRY_DELAY;
      const bare = buildChildEnv({ runId: "sub-9901", agent: "worker" }, "w5:p1", "/runs/sub-9901");
      expect("PI_SUBAGENT_WALK_TIMEOUT" in bare).toBe(false);
      expect("PI_SUBAGENT_WALK_RETRY_DELAY" in bare).toBe(false);
      process.env.PI_SUBAGENT_WALK_TIMEOUT = "";
      process.env.PI_SUBAGENT_WALK_RETRY_DELAY = "";
      const empty = buildChildEnv({ runId: "sub-9902", agent: "worker" }, "w5:p1", "/runs/sub-9902");
      expect("PI_SUBAGENT_WALK_TIMEOUT" in empty).toBe(false);
      expect("PI_SUBAGENT_WALK_RETRY_DELAY" in empty).toBe(false);
      process.env.PI_SUBAGENT_WALK_TIMEOUT = "45";
      process.env.PI_SUBAGENT_WALK_RETRY_DELAY = "0";
      const tuned = buildChildEnv({ runId: "sub-9903", agent: "worker" }, "w5:p1", "/runs/sub-9903");
      expect(tuned.PI_SUBAGENT_WALK_TIMEOUT).toBe("45");
      expect(tuned.PI_SUBAGENT_WALK_RETRY_DELAY).toBe("0");
    } finally {
      if (prevTimeout === undefined) delete process.env.PI_SUBAGENT_WALK_TIMEOUT;
      else process.env.PI_SUBAGENT_WALK_TIMEOUT = prevTimeout;
      if (prevDelay === undefined) delete process.env.PI_SUBAGENT_WALK_RETRY_DELAY;
      else process.env.PI_SUBAGENT_WALK_RETRY_DELAY = prevDelay;
    }
  });


  test("omits the parent pane when the orchestrator has none", () => {
    const env = buildChildEnv({ runId: "sub-0009", agent: "worker" }, undefined, "/runs/sub-0009");
    expect(env.PI_SUBAGENT_PARENT_PANE).toBeUndefined();
    expect(env.PI_SUBAGENT_RUN_ID).toBe("sub-0009");
  });

  test("stamps the full chain into the child's env", () => {
    const ancestry = [
      { pane: "w5:p3", runId: "sub-96ba", agent: "worker" },
      { pane: "w1:p1", runId: "", agent: "" },
    ];
    const env = buildChildEnv(
      { runId: "sub-9331", agent: "reviewer" },
      "w5:p3",
      "/runs/sub-9331",
      ["worker", "reviewer"],
      undefined,
      undefined,
      ancestry,
    );
    expect(env["PI_SUBAGENT_ANCESTRY"]).toBe("w5:p3|sub-96ba|worker;w1:p1||");
    // An empty chain crosses nothing: today's env, byte for byte.
    const bare = buildChildEnv({ runId: "sub-9332", agent: "reviewer" }, "w5:p3", "/runs/sub-9332");
    expect(bare["PI_SUBAGENT_ANCESTRY"]).toBeUndefined();
    const key = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const withKeys = buildChildEnv({ runId: "sub-9333", agent: "reviewer" }, "w5:p3", "/runs/sub-9333", undefined, undefined, undefined, ancestry, undefined, [{ pane: "w5:p3", runId: "sub-96ba", agent: "worker", publicKey: key }]);
    expect(withKeys[REPLY_KEYS_ENV]).toBe(`w5:p3|sub-96ba|worker|${key}`);
    expect(bare[REPLY_KEYS_ENV]).toBeUndefined();
  });

  test("childReplyKeys prepends this process's public key and passes through without a pane", () => {
    const key = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const rootKey = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
    expect(childReplyKeys({ HERDR_PANE_ID: "w5:p3", PI_SUBAGENT_RUN_ID: "sub-96ba", PI_SUBAGENT_AGENT: "worker", [REPLY_KEYS_ENV]: `w1:p1|||${rootKey}` } as NodeJS.ProcessEnv, key)).toEqual([
      { pane: "w5:p3", runId: "sub-96ba", agent: "worker", publicKey: key },
      { pane: "w1:p1", runId: "", agent: "", publicKey: rootKey },
    ]);
    expect(childReplyKeys({ [REPLY_KEYS_ENV]: `w1:p1|||${rootKey}` } as NodeJS.ProcessEnv, key)).toEqual([{ pane: "w1:p1", runId: "", agent: "", publicKey: rootKey }]);
    expect(parseReplyKeys(`w1:p1|||${rootKey}`)).toEqual([{ pane: "w1:p1", runId: "", agent: "", publicKey: rootKey }]);
  });
  test("carries the runtime fallback chain when the child has one", () => {
    // The chain is what makes a running child hop on error rather than
    // re-asking the model that just failed.
    const env = buildChildEnv({ runId: "sub-0010", agent: "worker" }, "w5:p1", "/runs", ["worker"], [
      "qwen/qwen3.8-27b",
      "anthropic/claude-opus-5",
    ]);
    expect(env.PI_FALLBACK_CHAIN).toBe("qwen/qwen3.8-27b,anthropic/claude-opus-5");
  });

  test("emits the var for any non-empty chain, including a single unpinned entry", () => {
    // The child always launches on `fallback/auto`, so a one-model chain must
    // cross too: without the var the child's router registers nothing and
    // `fallback/auto` is unresolvable. Only an absent or empty chain omits it.
    const none = buildChildEnv({ runId: "sub-0011", agent: "worker" }, "w5:p1", "/runs");
    expect(none.PI_FALLBACK_CHAIN).toBeUndefined();
    const single = buildChildEnv({ runId: "sub-0012", agent: "worker" }, "w5:p1", "/runs", [
      "worker",
    ], ["qwen/qwen3.8-27b"]);
    expect(single.PI_FALLBACK_CHAIN).toBe("qwen/qwen3.8-27b");
    const empty = buildChildEnv({ runId: "sub-0013", agent: "worker" }, "w5:p1", "/runs", [
      "worker",
    ], []);
    expect(empty.PI_FALLBACK_CHAIN).toBeUndefined();
  });

  test("a one-entry pinned chain emits the var, because the router must apply the pin", () => {
    // The contrast with the unpinned case above: the pin is the reason the
    // router exists here, so the var must cross.
    const pinned = buildChildEnv(
      { runId: "sub-0014", agent: "worker" },
      "w5:p1",
      "/runs",
      ["worker"],
      ["qwen/qwen3.8-27b|high"],
    );
    expect(pinned.PI_FALLBACK_CHAIN).toBe("qwen/qwen3.8-27b|high");
  });
  test("forwards the parent's profile dir so the child resolves the same profile", () => {
    // The child must run the same fleet and skill catalogue as the parent, so
    // the profile dir crosses when — and only when — the parent has one set.
    const prev = process.env[ENV_AGENT_DIR];
    process.env[ENV_AGENT_DIR] = "/tmp/fakeprofile";
    try {
      const env = buildChildEnv({ runId: "sub-0015", agent: "worker" }, "w5:p1", "/runs/sub-0015");
      expect(env[ENV_AGENT_DIR]).toBe("/tmp/fakeprofile");
    } finally {
      if (prev === undefined) delete process.env[ENV_AGENT_DIR];
      else process.env[ENV_AGENT_DIR] = prev;
    }
  });

  test("leaves the profile var absent when the parent has none set", () => {
    // An unset var must stay absent, not forwarded empty: an empty value would
    // make the child resolve an empty agent dir, and the default profile's
    // resolution must be untouched.
    const prev = process.env[ENV_AGENT_DIR];
    delete process.env[ENV_AGENT_DIR];
    try {
      const env = buildChildEnv({ runId: "sub-0016", agent: "worker" }, "w5:p1", "/runs/sub-0016");
      expect(ENV_AGENT_DIR in env).toBe(false);
    } finally {
      if (prev === undefined) delete process.env[ENV_AGENT_DIR];
      else process.env[ENV_AGENT_DIR] = prev;
    }
  });

  test("herdr stamps direct, nested, and health-check records and child env without replacing nested root", () => {
    // Direct: the computed root id crosses as the explicit trailing argument.
    const direct = buildChildEnv(
      { runId: "sub-0030", agent: "worker" },
      "w5:p1",
      "/runs/sub-0030",
      ["worker"],
      undefined,
      undefined,
      [],
      "root-direct",
    );
    expect(direct[ROOT_SESSION_ENV]).toBe("root-direct");

    // Nested: the record already carries the root it inherited; with no
    // explicit argument the stamped value crosses, not the child's own id.
    const nested = buildChildEnv(
      { runId: "sub-0031", agent: "worker", rootSessionId: "root-nested" },
      "w5:p1",
      "/runs/sub-0031",
    );
    expect(nested[ROOT_SESSION_ENV]).toBe("root-nested");
    // An explicit argument wins over a (stale) record stamp.
    const reStamped = buildChildEnv(
      { runId: "sub-0031", agent: "worker", rootSessionId: "stale-root" },
      "w5:p1",
      "/runs/sub-0031",
      ["worker"],
      undefined,
      undefined,
      [],
      "root-nested",
    );
    expect(reStamped[ROOT_SESSION_ENV]).toBe("root-nested");

    // Health check: a record carrying healthCheckOf stamps like any other.
    const healthCheck = buildChildEnv(
      {
        runId: "sub-0032",
        agent: "healthcheck",
        rootSessionId: "root-health",
      },
      "w5:p1",
      "/runs/sub-0032",
    );
    expect(healthCheck[ROOT_SESSION_ENV]).toBe("root-health");
  });

  test("forwards the parent's published environment and cwd map when no explicit environment is supplied", () => {
    const prevRemoteEnv = process.env[ENV_VAR];
    const prevRemoteCwd = process.env.PI_REMOTE_CWD;
    try {
      process.env[ENV_VAR] = "hornet";
      process.env.PI_REMOTE_CWD = '{\"hornet\":\"/srv/work\"}';
      const env = buildChildEnv({ runId: "sub-0017", agent: "worker" }, "w5:p1", "/runs/sub-0017");
      expect(env[ENV_VAR]).toBe("hornet");
      expect(env.PI_REMOTE_CWD).toBe('{\"hornet\":\"/srv/work\"}');
    } finally {
      if (prevRemoteEnv === undefined) delete process.env[ENV_VAR];
      else process.env[ENV_VAR] = prevRemoteEnv;
      if (prevRemoteCwd === undefined) delete process.env.PI_REMOTE_CWD;
      else process.env.PI_REMOTE_CWD = prevRemoteCwd;
    }
  });

  test("an explicit environment overrides the parent's published value, but the cwd map still crosses verbatim", () => {
    const prevRemoteEnv = process.env[ENV_VAR];
    const prevRemoteCwd = process.env.PI_REMOTE_CWD;
    try {
      process.env[ENV_VAR] = "hornet";
      process.env.PI_REMOTE_CWD = '{\"hornet\":\"/srv/work\",\"eagle\":\"/srv/eagle\"}';
      const env = buildChildEnv(
        { runId: "sub-0018", agent: "worker" },
        "w5:p1",
        "/runs/sub-0018",
        ["worker"],
        undefined,
        undefined,
        [],
        undefined,
        undefined,
        "eagle",
      );
      expect(env[ENV_VAR]).toBe("eagle");
      // A child on a different host selects its own entry from the map, so
      // the parent's map crosses unchanged even for an explicit environment.
      expect(env.PI_REMOTE_CWD).toBe('{\"hornet\":\"/srv/work\",\"eagle\":\"/srv/eagle\"}');
    } finally {
      if (prevRemoteEnv === undefined) delete process.env[ENV_VAR];
      else process.env[ENV_VAR] = prevRemoteEnv;
      if (prevRemoteCwd === undefined) delete process.env.PI_REMOTE_CWD;
      else process.env.PI_REMOTE_CWD = prevRemoteCwd;
    }
  });

  test("an explicit local environment is stamped, not left to the parent's published value", () => {
    const prevRemoteEnv = process.env[ENV_VAR];
    try {
      process.env[ENV_VAR] = "hornet";
      const env = buildChildEnv(
        { runId: "sub-0019", agent: "worker" },
        "w5:p1",
        "/runs/sub-0019",
        ["worker"],
        undefined,
        undefined,
        [],
        undefined,
        undefined,
        LOCAL_ENV,
      );
      expect(env[ENV_VAR]).toBe(LOCAL_ENV);
    } finally {
      if (prevRemoteEnv === undefined) delete process.env[ENV_VAR];
      else process.env[ENV_VAR] = prevRemoteEnv;
    }
  });

  test("omits both remote vars when neither an explicit environment nor published values exist", () => {
    const prevRemoteEnv = process.env[ENV_VAR];
    const prevRemoteCwd = process.env.PI_REMOTE_CWD;
    try {
      delete process.env[ENV_VAR];
      delete process.env.PI_REMOTE_CWD;
      const env = buildChildEnv({ runId: "sub-0020", agent: "worker" }, "w5:p1", "/runs/sub-0020");
      expect(ENV_VAR in env).toBe(false);
      expect("PI_REMOTE_CWD" in env).toBe(false);
    } finally {
      if (prevRemoteEnv === undefined) delete process.env[ENV_VAR];
      else process.env[ENV_VAR] = prevRemoteEnv;
      if (prevRemoteCwd === undefined) delete process.env.PI_REMOTE_CWD;
      else process.env.PI_REMOTE_CWD = prevRemoteCwd;
    }
  });

  test("omits empty published remote values instead of forwarding them", () => {
    const prevRemoteEnv = process.env[ENV_VAR];
    const prevRemoteCwd = process.env.PI_REMOTE_CWD;
    try {
      process.env[ENV_VAR] = "";
      process.env.PI_REMOTE_CWD = "";
      const env = buildChildEnv({ runId: "sub-0021", agent: "worker" }, "w5:p1", "/runs/sub-0021");
      expect(ENV_VAR in env).toBe(false);
      expect("PI_REMOTE_CWD" in env).toBe(false);
    } finally {
      if (prevRemoteEnv === undefined) delete process.env[ENV_VAR];
      else process.env[ENV_VAR] = prevRemoteEnv;
      if (prevRemoteCwd === undefined) delete process.env.PI_REMOTE_CWD;
      else process.env.PI_REMOTE_CWD = prevRemoteCwd;
    }
  });

  test("legacy records and malformed inherited ids remain absent", () => {
    // Legacy: no stamp on the record and no explicit argument.
    const legacy = buildChildEnv({ runId: "sub-0033", agent: "worker" }, "w5:p1", "/runs/sub-0033");
    expect(ROOT_SESSION_ENV in legacy).toBe(false);
    // A non-string stamp on a planted record is not a valid id.
    const planted = buildChildEnv(
      { runId: "sub-0034", agent: "worker", rootSessionId: 42 } as unknown as { runId: string; agent: string },
      "w5:p1",
      "/runs/sub-0034",
    );
    expect(ROOT_SESSION_ENV in planted).toBe(false);
    // A malformed explicit argument crosses nothing.
    const malformed = buildChildEnv(
      { runId: "sub-0035", agent: "worker" },
      "w5:p1",
      "/runs/sub-0035",
      ["worker"],
      undefined,
      undefined,
      [],
      "bad id!",
    );
    expect(ROOT_SESSION_ENV in malformed).toBe(false);
  });
});

describe("childFallbackChain", () => {
  test("is the declared model followed by its fallbacks", () => {
    expect(
      childFallbackChain(undefined, {
        model: "openai/gpt-5.6-sol",
        fallbackModels: ["anthropic/claude-opus-5", "qwen/qwen3.8-27b"],
      }),
    ).toEqual(["openai/gpt-5.6-sol", "anthropic/claude-opus-5", "qwen/qwen3.8-27b"]);
  });

  test("an explicitly requested model is a one-entry chain, pin kept and no fallbacks appended", () => {
    // The caller named exactly this model for this run, so the chain is just
    // that model — hopping off it mid-run would be a surprise, not a recovery.
    expect(
      childFallbackChain("my/pinned|low", {
        model: "openai/gpt-5.6-sol",
        fallbackModels: ["qwen/qwen3.8-27b"],
      }),
    ).toEqual(["my/pinned|low"]);
  });
  test("an explicitly requested pinned model is a one-entry chain with its pin", () => {
    const agent = {
      model: "openai/gpt-5.6-sol",
      fallbackModels: ["anthropic/claude-opus-5", "qwen/qwen3.8-27b"],
    };
    expect(childFallbackChain("openai/x|high", agent)).toEqual(["openai/x|high"]);
  });

  test("naming the router itself yields no chain — it cannot route to itself", () => {
    // The chain is only ever served by the router, and the router resolves to
    // a physical model, never to `fallback/auto` again: such a child is dead
    // on its first request, so the launcher refuses up front.
    const agent = {
      model: "openai/gpt-5.6-sol",
      fallbackModels: ["qwen/qwen3.8-27b"],
    };
    expect(childFallbackChain("fallback/auto", agent)).toBeUndefined();
    // Case-insensitive, so `FALLBACK/AUTO` in a hand-edited call is refused too.
    expect(childFallbackChain("FALLBACK/AUTO", agent)).toBeUndefined();
    // Whitespace around the ref is normalised before the comparison.
    expect(childFallbackChain("  fallback/auto  ", agent)).toBeUndefined();
  });

  test("an explicit request with an invalid |level pin is refused, not silently dropped", () => {
    // The item grammar degrades `openai/x|ultra` to `openai/x`; an explicit
    // request names exactly this model for this run, so a pin it wrote must be
    // one the router applies. An invalid pin is a refusal, and the spawn then
    // reports it with the requested-model message.
    const agent = { model: "openai/gpt-5.6-sol", fallbackModels: ["qwen/qwen3.8-27b"] };
    expect(childFallbackChain("openai/x|ultra", agent)).toBeUndefined();
    // Levels are exact: case-sensitive, no trimming.
    expect(childFallbackChain("openai/x|HIGH", agent)).toBeUndefined();
    expect(childFallbackChain("openai/x|", agent)).toBeUndefined();
    // A valid pin is still accepted.
    expect(childFallbackChain("openai/x|high", agent)).toEqual(["openai/x|high"]);
  });

  test("a bare `auto` is the router's own model id and is refused in an explicit request", () => {
    // `auto` is `FALLBACK_MODEL_ID` — the router's model, not a physical model
    // the router can route to. A request for it is refused like `fallback/auto`.
    const agent = { model: "openai/gpt-5.6-sol", fallbackModels: ["qwen/qwen3.8-27b"] };
    expect(childFallbackChain("auto", agent)).toBeUndefined();
    expect(childFallbackChain("  AUTO  ", agent)).toBeUndefined();
  });

  test("a whitespace-only request is treated as no request", () => {
    const agent = {
      model: "openai/gpt-6.0-sol",
      fallbackModels: ["qwen/qwen3.8-27b"],
    };
    expect(childFallbackChain("   ", agent)).toEqual([
      "openai/gpt-6.0-sol",
      "qwen/qwen3.8-27b",
    ]);
  });

  test("a declared model naming the router itself is skipped, not a chain head", () => {
    // `fallback/auto` in a declaration names the router, not a model: it is
    // unusable, so the next valid entry becomes the head (or nothing, if none).
    expect(
      childFallbackChain(undefined, {
        model: "fallback/auto",
        fallbackModels: ["qwen/qwen3.8-27b"],
      }),
    ).toEqual(["qwen/qwen3.8-27b"]);
    expect(
      childFallbackChain(undefined, { model: "FALLBACK/AUTO", fallbackModels: [] }),
    ).toBeUndefined();
  });

  test("a pi-style `ref:level` request is converted to `ref|level`", () => {
    // pi's own `--model ref:level` form is translated on the way in, so a
    // request written the way pi writes it keeps working.
    const agent = { model: "openai/gpt-5.6-sol", fallbackModels: ["qwen/qwen3.8-27b"] };
    expect(childFallbackChain("openai/gpt-5.6-sol:high", agent)).toEqual([
      "openai/gpt-5.6-sol|high",
    ]);
    // Only a plain ref (no other colon) is converted: `openai:gpt:high` does
    // not parse at all and stays a refusal.
    expect(childFallbackChain("openai:gpt:high", agent)).toBeUndefined();
  });

  test("an agent with no fallbacks still gets a one-entry chain", () => {
    // A single unpinned model is a legal chain: the child launches on the
    // router, so there is no "no chain" case for a declared model.
    expect(childFallbackChain(undefined, { model: "qwen/qwen3.8-27b" })).toEqual([
      "qwen/qwen3.8-27b",
    ]);
    expect(
      childFallbackChain(undefined, { model: "qwen/qwen3.8-27b", fallbackModels: [] }),
    ).toEqual(["qwen/qwen3.8-27b"]);
  });

  test("an agent with no declared model uses its first valid fallback as the chain head", () => {
    // Without a primary the first fallback becomes the chain head; a single
    // valid fallback is still a one-entry chain.
    expect(childFallbackChain(undefined, { fallbackModels: ["qwen/qwen3.8-27b"] })).toEqual([
      "qwen/qwen3.8-27b",
    ]);
  });

  test("drops a fallback that repeats the primary, leaving a one-entry chain", () => {
    // The dedupe collapses this to one model, which is still a legal chain.
    expect(
      childFallbackChain(undefined, {
        model: "qwen/qwen3.8-27b",
        fallbackModels: ["qwen/qwen3.8-27b"],
      }),
    ).toEqual(["qwen/qwen3.8-27b"]);
  });

  test("keeps declared order and drops later duplicates", () => {
    expect(childFallbackChain(undefined, { model: "a", fallbackModels: ["c", "b", "c"] })).toEqual([
      "a",
      "c",
      "b",
    ]);
  });

  test("returns the declaration canonicalised, in priority order", () => {
    // The chain is the declaration itself, canonicalised through the item
    // grammar — the primary first, then the fallbacks, deduped by ref.
    const agent = {
      model: "openai/gpt-5.6-sol",
      fallbackModels: ["anthropic/claude-opus-5", "qwen/qwen3.8-27b"],
    };
    expect(childFallbackChain(undefined, agent)).toEqual([
      "openai/gpt-5.6-sol",
      "anthropic/claude-opus-5",
      "qwen/qwen3.8-27b",
    ]);
  });

  test("a grammar-rejected item is dropped from the chain, and the env carries the strict chain", () => {
    // `bad:ref` carries the legacy `:` separator, so the item grammar rejects
    // it. The chain drops it: the router must not advertise a model it cannot
    // resolve. With the valid entries the child launches on `fallback/auto`
    // with the strict chain in the env var.
    const agent = {
      model: "openai/gpt-5.6-sol",
      fallbackModels: ["bad:ref", "qwen/qwen3.8-27b|low"],
    };
    const chain = childFallbackChain(undefined, agent);
    expect(chain).toEqual(["openai/gpt-5.6-sol", "qwen/qwen3.8-27b|low"]);
    const env = buildChildEnv(
      { runId: "sub-0015", agent: "worker" },
      "w5:p1",
      "/runs",
      ["worker"],
      chain,
    );
    expect(env.PI_FALLBACK_CHAIN).toBe("openai/gpt-5.6-sol,qwen/qwen3.8-27b|low");
  });

  test("a single pinned primary is a chain: the router is the only place a pin applies", () => {
    expect(
      childFallbackChain(undefined, { model: "openai/gpt-5.6-sol|high", fallbackModels: [] }),
    ).toEqual(["openai/gpt-5.6-sol|high"]);
    expect(childFallbackChain(undefined, { model: "openai/gpt-5.6-sol|high" })).toEqual([
      "openai/gpt-5.6-sol|high",
    ]);
  });

  test("pins survive the handoff verbatim, in declaration order", () => {
    expect(
      childFallbackChain(undefined, {
        model: "openai/gpt-5.6-sol|high",
        fallbackModels: ["anthropic/claude-opus-5", "qwen/qwen3.8-27b|low"],
      }),
    ).toEqual([
      "openai/gpt-5.6-sol|high",
      "anthropic/claude-opus-5",
      "qwen/qwen3.8-27b|low",
    ]);
  });

  test("dedup is by ref, case-insensitively, first occurrence winning — pin or no pin", () => {
    expect(
      childFallbackChain(undefined, {
        model: "qwen/qwen3.8-27b",
        fallbackModels: ["QWEN/qwen3.8-27b|high", "openai/gpt-5.6-sol"],
      }),
    ).toEqual(["qwen/qwen3.8-27b", "openai/gpt-5.6-sol"]);
    expect(
      childFallbackChain(undefined, {
        model: "QWEN/qwen3.8-27b|high",
        fallbackModels: ["qwen/qwen3.8-27b"],
      }),
    ).toEqual(["QWEN/qwen3.8-27b|high"]);
  });

  test("an item the item grammar rejects is dropped, so the launcher and router agree", () => {
    // `qwen/qwen3.8-27b:high` carries a legacy `:level` suffix the router would
    // drop; keeping it here would advertise a chain the child does not serve.
    expect(
      childFallbackChain(undefined, {
        model: "openai/gpt-5.6-sol",
        fallbackModels: ["qwen/qwen3.8-27b:high", "anthropic/claude-opus-5"],
      }),
    ).toEqual(["openai/gpt-5.6-sol", "anthropic/claude-opus-5"]);
  });
  test("returns undefined only when no valid reference exists at all", () => {
    // Nothing requested and nothing declared that the item grammar accepts:
    // the caller must refuse the launch, because the router has nothing to serve.
    expect(childFallbackChain(undefined, {})).toBeUndefined();
    expect(
      childFallbackChain(undefined, { model: "bad:ref", fallbackModels: ["also:bad"] }),
    ).toBeUndefined();
    expect(childFallbackChain("bad:ref", { model: "openai/gpt-5.6-sol" })).toBeUndefined();
  });
});

describe("readReports", () => {
  test("parses the report log and tolerates a partial final line", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sub-herdr-test-"));
    writeFileSync(
      join(dir, "reports.jsonl"),
      `${JSON.stringify({ at: 1, message: "first" })}\n${JSON.stringify({ at: 2, message: "second" })}\n{"at":3,"mes`,
    );
    expect(await readReports(dir)).toEqual([
      { at: 1, message: "first" },
      { at: 2, message: "second" },
    ]);
  });

  test("returns [] when the child never reported", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sub-herdr-test-"));
    expect(await readReports(dir)).toEqual([]);
  });
});

describe("readRunRecordFromDisk", () => {
  const record = (runId: string) => ({
    runId,
    agent: "reviewer",
    task: "t",
    pane: "w3:p2",
    workspace: "/tmp/x",
    startedAt: 1,
    finishedAt: 2,
    status: "done" as const,
    profileName: "work",
  });

  /** A runs dir (the reader's base) holding one run dir with a meta. */
  const runsDirWith = (runId: string, meta: unknown): string => {
    const runsDir = mkdtempSync(join(tmpdir(), "sub-herdr-test-"));
    const runDir = join(runsDir, runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "meta.json"), typeof meta === "string" ? meta : JSON.stringify(meta));
    return runsDir;
  };

  test("reads a valid meta whose runId matches the dir name", () => {
    const runsDir = runsDirWith("sub-a3f1", record("sub-a3f1"));
    expect(readRunRecordFromDisk(runsDir, "sub-a3f1")).toEqual(record("sub-a3f1"));
  });

  test("rejects a meta whose runId does not match the dir name", () => {
    const runsDir = runsDirWith("sub-a3f1", record("sub-other"));
    expect(readRunRecordFromDisk(runsDir, "sub-a3f1")).toBeUndefined();
  });

  test("a missing or unreadable dir is undefined", () => {
    const runsDir = mkdtempSync(join(tmpdir(), "sub-herdr-test-"));
    expect(readRunRecordFromDisk(runsDir, "sub-a3f1")).toBeUndefined();
    const partial = runsDirWith("sub-a3f1", "{" /* partial */);
    expect(readRunRecordFromDisk(partial, "sub-a3f1")).toBeUndefined();
  });

  test("a meta without a string runId is not a record", () => {
    const runsDir = runsDirWith("sub-a3f1", { agent: "x" });
    expect(readRunRecordFromDisk(runsDir, "sub-a3f1")).toBeUndefined();
  });

  test("an id outside the run-id shape is refused before the filesystem", () => {
    // The reader derives the dir from the id, so `../x` would resolve outside
    // the runs dir; the shape check keeps it off the filesystem entirely.
    const runsDir = runsDirWith("sub-a3f1", record("sub-a3f1"));
    expect(readRunRecordFromDisk(runsDir, "../x")).toBeUndefined();
    // And the same id still reads when it is well-formed.
    expect(readRunRecordFromDisk(runsDir, "sub-a3f1")).toEqual(record("sub-a3f1"));
  });
});

// ---------------------------------------------------------------------------
// endedCleanly (identical in lib-adjacent child-done)
// ---------------------------------------------------------------------------

describe("endedCleanly", () => {
  test("true only for a clean assistant stop", () => {
    expect(endedCleanly([{ role: "assistant", stopReason: "stop" }])).toBe(true);
    expect(endedCleanly([{ role: "assistant", stopReason: "error" }])).toBe(false);
    expect(endedCleanly([{ role: "assistant", stopReason: "aborted" }])).toBe(false);
    expect(endedCleanly([{ role: "assistant", stopReason: "stop" }, { role: "user" }])).toBe(false);
    expect(endedCleanly([])).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// rundir: the contract shared across the parent/child process seam
// ---------------------------------------------------------------------------

describe("rundir paths", () => {
  test("derives a run directory from the agent dir and run id", () => {
    // Expected values are derived with join() — the same op runsDir/runDir use
    // — so the fixture is platform-neutral: a "/..." literal never matches
    // join() on win32, where it resolves against C:\.
    const agentDir = "/home/u/.pi/agent";
    expect(runsDir(agentDir)).toBe(join(agentDir, "subagent-runs"));
    expect(runDir(agentDir, "sub-a3f1")).toBe(join(agentDir, "subagent-runs", "sub-a3f1"));
  });

  test("names the files inside a run directory", () => {
    const d = runDir("/agent", "sub-0001");
    expect(metaPath(d)).toBe(join(d, "meta.json"));
    expect(reportsPath(d)).toBe(join(d, "reports.jsonl"));
    expect(systemPromptPath(d)).toBe(join(d, "system-prompt.md"));
  });

  test("hangs the sidecar off the session file, not the run directory", () => {
    // pi mints the timestamp prefix, so the sidecar can only be derived from
    // whatever the session file turned out to be called.
    expect(exitPath("/runs/sub-1/2026-01-01T00-00-00_sub-1.jsonl")).toBe(
      "/runs/sub-1/2026-01-01T00-00-00_sub-1.jsonl.exit",
    );
  });

  test("matches a session file by run id, not by prefix", () => {
    expect(isSessionFileFor("2026-01-01T00-00-00_sub-a3f1.jsonl", "sub-a3f1")).toBe(true);
    // A different run whose id merely contains ours must not match.
    expect(isSessionFileFor("2026-01-01T00-00-00_sub-a3f1x.jsonl", "sub-a3f1")).toBe(false);
    expect(isSessionFileFor("meta.json", "sub-a3f1")).toBe(false);
    expect(isSessionFileFor("2026_sub-a3f1.jsonl.exit", "sub-a3f1")).toBe(false);
  });
});

describe("hasExitSidecar", () => {
  const ID = "sub-5e1d";
  const fixture = (names: string[]): string => {
    const dir = mkdtempSync(join(tmpdir(), "herdr-sidecar-"));
    for (const n of names) writeFileSync(join(dir, n), "");
    return dir;
  };

  test("a matching session file with its sidecar beside it", () => {
    expect(hasExitSidecar(fixture([`1750_${ID}.jsonl`, `1750_${ID}.jsonl.exit`]), ID)).toBe(true);
  });

  test("a session file without a sidecar", () => {
    expect(hasExitSidecar(fixture([`1750_${ID}.jsonl`, "meta.json"]), ID)).toBe(false);
  });

  test("a sidecar that belongs to another run", () => {
    expect(hasExitSidecar(fixture([`1750_${ID}.jsonl`, "1750_sub-0000.jsonl", "1750_sub-0000.jsonl.exit"]), ID)).toBe(false);
  });

  test("sidecar-like names with no valid session file", () => {
    expect(hasExitSidecar(fixture([`1750_${ID}.jsonl.exit`, `${ID}.exit`, `1750_${ID}x.jsonl`, `1750_${ID}x.jsonl.exit`]), ID)).toBe(false);
  });

  test("a missing or unreadable directory is false, never a throw", () => {
    expect(hasExitSidecar(join(tmpdir(), "herdr-sidecar-does-not-exist", "x"), ID)).toBe(false);
    // A regular file where the directory should be: readdirSync throws ENOTDIR.
    const dir = fixture(["not-a-dir"]);
    expect(hasExitSidecar(join(dir, "not-a-dir"), ID)).toBe(false);
  });
});

describe("rundir record shapes", () => {
  test("the child's report line is exactly what the parent's reader accepts", () => {
    // The drift this module exists to prevent: writer and reader are now the
    // same pair of functions, so this round-trip is the contract.
    const line = formatReportLine("found the bug", 1700);
    expect(line.endsWith("\n")).toBe(true);
    expect(parseReportLine(line)).toEqual({ at: 1700, message: "found the bug" });
  });


  test("a report line tolerates a truncated tail and junk", () => {
    expect(parseReportLine('{"at":1,"message":"half')).toBeUndefined();
    expect(parseReportLine("")).toBeUndefined();
    expect(parseReportLine("   ")).toBeUndefined();
    expect(parseReportLine('{"at":1}')).toBeUndefined(); // no message
    expect(parseReportLine('{"message":"x"}')).toEqual({ at: 0, message: "x" });
  });

  test("the sidecar records when a run finished, never what it concluded", () => {
    const parsed = JSON.parse(formatExitSidecar(4242));
    expect(parsed).toEqual({ type: "done", at: 4242 });
  });

  test("hasRunId needs only a runId; isRunRecord also needs a known status", () => {
    // loadRegistry and adoption read every meta.json on disk, including ones
    // truncated by a parent that crashed mid-spawn: `hasRunId` is their guard.
    expect(hasRunId({ runId: "sub-1" })).toBe(true);
    expect(hasRunId({ agent: "worker" })).toBe(false);
    expect(hasRunId(null)).toBe(false);
    expect(hasRunId("sub-1")).toBe(false);
    expect(hasRunId({ runId: 42 })).toBe(false);
    // The strict reader guard (the kanban board) also refuses an unrecognised status.
    expect(isRunRecord({ runId: "sub-1" })).toBe(false);
    expect(isRunRecord({ runId: "sub-1", status: "running" })).toBe(true);
    expect(isRunRecord({ runId: "sub-1", status: "bogus" })).toBe(false);
    expect(isRunRecord({ runId: "sub-1", status: 42 })).toBe(false);
    expect(isRunRecord({ runId: 42, status: "running" })).toBe(false);
    for (const status of RUN_STATUSES) {
      expect(isRunStatus(status)).toBe(true);
      expect(isRunRecord({ runId: "sub-1", status })).toBe(true);
    }
    expect(isRunStatus("unknown")).toBe(false);
  });

  test("asRunRecord widens a run-id-only record without checking or copying", () => {
    // The load/adoption tolerance `hasRunId` grants is carried into the registry
    // by this one cast: the same object comes back, and the strict reader guard
    // still refuses the record. Tolerance moved location; it did not grow.
    const truncated = { runId: "sub-1" };
    expect(hasRunId(truncated)).toBe(true);
    expect(asRunRecord(truncated)).toBe(truncated);
    expect(isRunRecord(truncated)).toBe(false);
  });

  test("readRunRecordFromDisk adopts a record with no status", () => {
    // Adoption uses the relaxed guard: a truncated meta.json is still a run.
    const runs = mkdtempSync(join(tmpdir(), "sub-herdr-test-"));
    mkdirSync(join(runs, "sub-00aa"));
    writeFileSync(join(runs, "sub-00aa", "meta.json"), JSON.stringify({ runId: "sub-00aa" }));
    expect(readRunRecordFromDisk(runs, "sub-00aa")).toEqual({ runId: "sub-00aa" } as never);
  });

  test("a record carries no runDir, because the path is derived", () => {
    // Guards the decision: a stored path is a second source of truth that can
    // disagree with where the file was actually found.
    const rec = { runId: "sub-1", agent: "worker", task: "t", cwd: "/", status: "running" as const, startedAt: 1 };
    expect(isRunRecord(rec)).toBe(true);
    expect(Object.keys(rec)).not.toContain("runDir");
  });

  test("a present non-string healthCheckOf is accepted and treated as absent", () => {
    // Historical records carry no healthCheckOf and must stay valid.
    expect(hasRunId({ runId: "sub-1" })).toBe(true);
    // A health-check record points back at the run it is diagnosing.
    const rec = {
      runId: "sub-aaaa",
      agent: "healthcheck",
      task: "t",
      cwd: "/",
      status: "running" as const,
      startedAt: 1,
      healthCheckOf: "sub-abcd",
    };
    expect(isRunRecord(rec)).toBe(true);
    // A present non-string healthCheckOf is now ACCEPTED (treated as absent):
    // runId is the only load-bearing requirement, and the reading sites guard
    // with typeof === "string" checks, so a corrupted value cannot key a bogus
    // registry entry — it must not make a live run invisible either.
    expect(isRunRecord({ ...rec, healthCheckOf: 42 })).toBe(true);
    expect(isRunRecord({ ...rec, healthCheckOf: { runId: "sub-abcd" } })).toBe(true);
    // A present null is a non-string too: JSON keeps the key, and it is treated
    // as absent, not record-fatal.
    expect(isRunRecord({ ...rec, healthCheckOf: null })).toBe(true);
    // runId remains the only load-bearing requirement.
    expect(isRunRecord({ runId: 42 })).toBe(false);
    expect(isRunRecord(null)).toBe(false);
  });

  test("a present non-string ownerPane is accepted and treated as absent", () => {
    // The run dir is global across pi processes; ownerPane names the spawning
    // parent's herdr pane. runId remains the only record-fatal requirement,
    // so ownership is loadable but not sweepable when missing or corrupted.
    const rec = {
      runId: "sub-aaaa",
      agent: "worker",
      task: "t",
      cwd: "/",
      status: "running" as const,
      startedAt: 1,
    };
    // Missing ownerPane (legacy) stays valid.
    expect(isRunRecord(rec)).toBe(true);
    // A string ownerPane is the stamped, sweepable case.
    expect(isRunRecord({ ...rec, ownerPane: "w9:p1" })).toBe(true);
    // A present non-string ownerPane is accepted (treated as absent at the
    // guarded read sites), not record-fatal.
    expect(isRunRecord({ ...rec, ownerPane: 42 })).toBe(true);
    expect(isRunRecord({ ...rec, ownerPane: { pane: "w9:p1" } })).toBe(true);
    // A present null is a non-string too: JSON keeps the key, and it is
    // treated as absent, not record-fatal.
    expect(isRunRecord({ ...rec, ownerPane: null })).toBe(true);
    // runId remains the only load-bearing requirement.
    expect(isRunRecord({ runId: 42, ownerPane: "w9:p1" })).toBe(false);
  });

});

describe("agentNameRejection", () => {
  test("accepts the names this repo's agents actually use", () => {
    for (const n of ["worker", "explorer", "librarian", "advisor", "planner", "reviewer", "spiker"]) {
      expect(agentNameRejection(n)).toBeUndefined();
    }
  });

  test("accepts digits, dashes and inner underscores", () => {
    for (const n of ["a", "n1", "mid_dle", "with-dash", "a1_b-c"]) {
      expect(agentNameRejection(n)).toBeUndefined();
    }
  });

  test("rejects exactly what herdr rejects", () => {
    // Verified against herdr 0.9.0, which answers `invalid_agent_name` for each
    // of these. A leading underscore cost a real diagnosis: it failed on every
    // candidate model and read as a broken fleet.
    for (const n of ["_lead", "-dash", "dot.name", "UPPER", "1digit", ""]) {
      expect(agentNameRejection(n)).toBeDefined();
    }
  });

  test("rejects a name longer than 32 characters", () => {
    expect(agentNameRejection("a".repeat(32))).toBeUndefined();
    expect(agentNameRejection("a".repeat(33))).toBeDefined();
  });

  test("names the offending agent and the rule", () => {
    const msg = agentNameRejection("_probe")!;
    expect(msg).toContain("_probe");
    expect(msg).toContain("lowercase letter");
  });
});

// ---------------------------------------------------------------------------
// herdrAgentName
// ---------------------------------------------------------------------------

describe("herdrAgentName", () => {
  // Regression: herdr agent names are unique server-wide. Registering children
  // under the bare definition name let one live `librarian` hold the name and
  // made five concurrent librarian delegations fail with `agent_name_taken` in
  // 4-11 ms each — burning every candidate model and reporting a dead fleet.
  test("is unique per run for the same agent", () => {
    const a = herdrAgentName("librarian", "sub-9622");
    const b = herdrAgentName("librarian", "sub-66bb");
    expect(a).not.toBe(b);
  });

  test("keeps the agent name readable as a prefix", () => {
    expect(herdrAgentName("librarian", "sub-9622")).toBe("librarian-sub-9622");
  });

  test("is deterministic for one run", () => {
    expect(herdrAgentName("worker", "sub-0d4e")).toBe(herdrAgentName("worker", "sub-0d4e"));
  });

  // The scoped name is what herdr actually receives, so it — not the bare
  // definition name — is what has to satisfy herdr's rule.
  test("stays a name herdr accepts for every agent in this repo", () => {
    for (const n of ["worker", "explorer", "librarian", "advisor", "planner", "reviewer", "spiker", "verifier"]) {
      const scoped = herdrAgentName(n, makeRunId());
      expect(agentNameRejection(scoped)).toBeUndefined();
      expect(scoped.length).toBeLessThanOrEqual(32);
    }
  });

});

// ---------------------------------------------------------------------------
// childNameRejection — the pre-spawn check, on the name herdr really gets
// ---------------------------------------------------------------------------

describe("childNameRejection", () => {
  test("accepts every agent definition in this repo", async () => {
    // The repo itself, not a hardcoded list: a ninth agent with a long name
    // must fail this test rather than slip past it.
    const agents = await discoverAgents(join(import.meta.dir, "..", "..", "agents"));
    expect(agents.length).toBeGreaterThan(0);
    for (const a of agents) {
      expect(childNameRejection(a.name, makeRunId())).toBeUndefined();
    }
  });

  // The whole launch composition, against the real agent files rather than a
  // fixture: this is the invariant a delegated child's model actually depends
  // on, and it spans two modules, so neither unit test alone would catch a
  // drift between them.
  test("every agent in this repo composes a consistent launch", async () => {
    const agents = await discoverAgents(join(import.meta.dir, "..", "..", "agents"));
    expect(agents.length).toBeGreaterThan(0);
    for (const a of agents) {
      const chain = childFallbackChain(undefined, a);
      // Every agent declares a model, so every agent composes a non-empty
      // chain that the router serves.
      expect(chain).toBeDefined();
      const env = buildChildEnv({ runId: "sub-0001", agent: a.name }, "w5:p1", "/runs", [a.name], chain);
      const argv = buildChildArgv({
        childDonePath: "/x/child-done.ts",
        runDir: "/runs",
        runId: "sub-0001",
        tools: a.tools,
      });
      const flagModel = argv[argv.indexOf("--model") + 1];

      // The child always launches on the router, and the env must describe the
      // chain it serves.
      expect(flagModel).toBe(FALLBACK_MODEL_REF);
      expect(env.PI_FALLBACK_CHAIN).toBe(chain!.join(","));
      // The primary must be the model the agent declared, or the agent's
      // stated preference is silently not what runs first.
      expect(chain![0]).toBe(a.model);

      // The handshake and the cycle check must survive.
      expect(env.PI_SUBAGENT_RUN_ID).toBe("sub-0001");
      expect(env.PI_SUBAGENT_AGENT).toBe(a.name);
      expect(env.PI_SUBAGENT_LINEAGE).toContain(a.name);

      // An explicit model is a one-entry chain with its pin kept and no
      // fallbacks appended.
      expect(childFallbackChain("some/pinned|low", a)).toEqual(["some/pinned|low"]);
    }
  });

  // 32 is herdr's ceiling and the suffix costs 9, so a definition name has 23
  // to spend. This is the gap the bare-name check left open: legal alone,
  // illegal once scoped, and it used to fail only after a pane was opened.
  test("rejects a name that is legal alone but too long once scoped", () => {
    expect(agentNameRejection("a".repeat(24))).toBeUndefined();
    expect(childNameRejection("a".repeat(24), "sub-9622")).toBeDefined();
  });

  test("accepts the longest name that still fits scoped", () => {
    expect(childNameRejection("a".repeat(23), "sub-9622")).toBeUndefined();
  });

  test("still rejects a malformed definition name", () => {
    for (const n of ["_lead", "UPPER", "dot.name", ""]) {
      expect(childNameRejection(n, "sub-9622")).toBeDefined();
    }
  });
});

// ---------------------------------------------------------------------------
// The wake notice
// ---------------------------------------------------------------------------

describe("formatNotice / parseNotice", () => {
  test("round-trips a report with its message", () => {
    const line = formatNotice("sub-a3f1", "explorer", "report", "found the seam in lib.ts");
    expect(parseNotice(line)).toEqual({
      runId: "sub-a3f1",
      agent: "explorer",
      kind: "report",
      text: "found the seam in lib.ts",
    });
  });

  test("round-trips a bare done notice", () => {
    const line = formatNotice("sub-0b2c", "worker", "done");
    expect(parseNotice(line)).toEqual({
      runId: "sub-0b2c",
      agent: "worker",
      kind: "done",
      text: "",
    });
  });

  test("carries a multi-line report body", () => {
    // herdr delivers the notice as one prompt; a report with newlines in it must
    // survive rather than being truncated at the first line.
    const body = "line one\nline two\nline three";
    expect(parseNotice(formatNotice("sub-1234", "planner", "report", body))?.text).toBe(body);
  });

  test("accepts every agent name this repo actually uses", () => {
    for (const agent of ["explorer", "librarian", "advisor", "planner", "reviewer", "spiker", "verifier", "worker"]) {
      expect(parseNotice(formatNotice("sub-00ff", agent, "done"))?.agent).toBe(agent);
    }
  });

  // The parser decides what the orchestrator *swallows*, so a false positive
  // eats a human's message. These are the shapes that must never match.
  test("does not match a human message, however bracket-shaped", () => {
    for (const text of [
      "",
      "run the tests",
      "[subagent] what is the status?",
      "[subagent sub-a3f1] legacy prefix without a kind",
      "[subagent sub-a3f1 (explorer)] no kind either",
      "[subagent sub-a3f1 (explorer) chatter] unknown kind",
      "[subagent sub-zzzz (explorer) done] run id is not hex",
      "[subagent sub-a3f1 (Explorer) done] agent name is capitalised",
      "[subagent sub-a3f1 (explorer) done", // unterminated
      "please tell me about [subagent sub-a3f1 (explorer) done]", // not at the start
    ]) {
      expect(parseNotice(text)).toBeUndefined();
    }
  });

  test("tolerates the surrounding whitespace a TUI submission can add", () => {
    const notice = parseNotice(`\n  ${formatNotice("sub-abcd", "reviewer", "report", "two findings")}  \n`);
    expect(notice?.runId).toBe("sub-abcd");
    expect(notice?.text).toBe("two findings");
  });

  test("a notice body that is itself a notice does not confuse the parser", () => {
    // A subagent quoting a notice back at its parent must parse as one report
    // whose body is the quoted text, not as the inner notice.
    const inner = formatNotice("sub-1111", "worker", "done");
    const outer = formatNotice("sub-2222", "reviewer", "report", inner);
    const parsed = parseNotice(outer);
    expect(parsed?.runId).toBe("sub-2222");
    expect(parsed?.kind).toBe("report");
    expect(parsed?.text).toBe(inner);
  });

  test("ids in a notice match the ids makeRunId mints", () => {
    // The grammar constrains the run id, so a drift in makeRunId's shape would
    // silently stop every notice from being recognised.
    const runId = makeRunId();
    expect(parseNotice(formatNotice(runId, "worker", "done"))?.runId).toBe(runId);
  });
  test("round-trips a stalled notice for a streaming overrun", () => {
    // The watchdog's exact text shape: phase, elapsed ms, and the visible
    // character count it had accumulated when the stream went quiet.
    const line = formatNotice("sub-a3f1", "worker", "stalled", "phase=streaming elapsedMs=300000 charsGenerated=1287");
    expect(parseNotice(line)).toEqual({
      runId: "sub-a3f1",
      agent: "worker",
      kind: "stalled",
      text: "phase=streaming elapsedMs=300000 charsGenerated=1287",
    });
  });

  test("round-trips a stalled notice for a tool overrun", () => {
    const line = formatNotice("sub-0b2c", "librarian", "stalled", "phase=tool elapsedMs=600000 tool=bash");
    expect(parseNotice(line)).toEqual({
      runId: "sub-0b2c",
      agent: "librarian",
      kind: "stalled",
      text: "phase=tool elapsedMs=600000 tool=bash",
    });
  });

  test("a stalled notice keeps the strict id/agent grammar it shares with report and done", () => {
    // The kind is the only thing that widened; the run-id and agent constraints
    // are untouched, so a malformed stalled notice is still swallowed-safe.
    expect(
      parseNotice("[subagent sub-a3f1 (explorer) stalled] phase=tool elapsedMs=600000 tool=bash"),
    ).toEqual({
      runId: "sub-a3f1",
      agent: "explorer",
      kind: "stalled",
      text: "phase=tool elapsedMs=600000 tool=bash",
    });
    // Non-hex run id.
    expect(
      parseNotice("[subagent sub-zzzz (explorer) stalled] phase=tool elapsedMs=600000 tool=bash"),
    ).toBeUndefined();
    // Capitalised agent name.
    expect(
      parseNotice("[subagent sub-a3f1 (Explorer) stalled] phase=tool elapsedMs=600000 tool=bash"),
    ).toBeUndefined();
    // An unknown kind next to the new one is still rejected.
    expect(
      parseNotice("[subagent sub-a3f1 (explorer) chatter] phase=tool elapsedMs=600000 tool=bash"),
    ).toBeUndefined();
    // A human's bracketed line that merely mentions the run is not a notice.
    expect(parseNotice("the run is [subagent sub-a3f1 (explorer) stalled]")).toBeUndefined();
  });

});

describe("hex-encoded pane notices", () => {
  test("encodePaneNotice emits the prefix plus lowercase UTF-8 hex", () => {
    expect(PANE_NOTICE_PREFIX).toBe(": subagent-hex-v1:");
    expect(encodePaneNotice("hi")).toBe(": subagent-hex-v1:6869");
    expect(encodePaneNotice("A")).toBe(": subagent-hex-v1:41");
    expect(encodePaneNotice("é")).toBe(": subagent-hex-v1:c3a9");
    expect(encodePaneNotice("")).toBe(PANE_NOTICE_PREFIX);
    const notice = formatNotice("sub-a3f1", "worker", "report", "found it");
    expect(encodePaneNotice(notice)).toBe(PANE_NOTICE_PREFIX + Buffer.from(notice, "utf8").toString("hex"));
    expect(encodePaneNotice(notice).slice(PANE_NOTICE_PREFIX.length)).toMatch(/^[0-9a-f]+$/);
  });

  test("parseNotice decodes a plain encoded notice exactly as the plain form", () => {
    const plain = formatNotice("sub-a3f1", "explorer", "report", "found the seam in lib.ts");
    expect(parseNotice(encodePaneNotice(plain))).toEqual(parseNotice(plain));
    expect(parseNotice(encodePaneNotice(plain))).toEqual({
      runId: "sub-a3f1",
      agent: "explorer",
      kind: "report",
      text: "found the seam in lib.ts",
    });
    expect(parseNotice(encodePaneNotice(formatNotice("sub-0b2c", "worker", "done")))).toEqual({
      runId: "sub-0b2c",
      agent: "worker",
      kind: "done",
      text: "",
    });
  });

  test("encoded notices round-trip multiline and Unicode bodies", () => {
    const body = "héllo — 🌍\nsecond line\nthird: $(not a command)";
    const parsed = parseNotice(encodePaneNotice(formatNotice("sub-1234", "planner", "report", body)));
    expect(parsed?.text).toBe(body);
    expect(parsed?.runId).toBe("sub-1234");
  });

  test("encoded notices round-trip a reroute", () => {
    const reroute = { parentAgent: "worker", parentRunId: "sub-96ba", deliveredTo: "orchestrator" };
    const plain = formatNotice("sub-9331", "reviewer", "report", "found X", reroute);
    expect(parseNotice(encodePaneNotice(plain))).toEqual({
      runId: "sub-9331",
      agent: "reviewer",
      kind: "report",
      text: "found X",
      reroute,
    });
  });

  test("encoded notices tolerate surrounding whitespace, as plain notices do", () => {
    const encoded = encodePaneNotice(formatNotice("sub-abcd", "reviewer", "report", "two findings"));
    const parsed = parseNotice(`\n  ${encoded}  \n`);
    expect(parsed?.runId).toBe("sub-abcd");
    expect(parsed?.text).toBe("two findings");
  });

  test("a large valid notice decodes without truncation", () => {
    const body = "x".repeat(5000) + "\n" + "y".repeat(5000);
    const parsed = parseNotice(encodePaneNotice(formatNotice("sub-1234", "worker", "report", body)));
    expect(parsed?.text).toBe(body);
    expect(parsed?.text.length).toBe(10001);
  });

  test("malformed envelopes are rejected", () => {
    const notice = formatNotice("sub-a3f1", "worker", "done");
    const hex = Buffer.from(notice, "utf8").toString("hex");
    for (const bad of [
      PANE_NOTICE_PREFIX, // empty hex
      `${PANE_NOTICE_PREFIX}6`, // odd length
      `${PANE_NOTICE_PREFIX}2F`, // uppercase hex
      `${PANE_NOTICE_PREFIX}${hex.toUpperCase()}`, // uppercase encoded notice
      `${PANE_NOTICE_PREFIX}zz`, // non-hex
      `${PANE_NOTICE_PREFIX}ff`, // invalid UTF-8
      `${PANE_NOTICE_PREFIX}c3`, // truncated UTF-8 sequence
      `${PANE_NOTICE_PREFIX}68 69`, // whitespace inside the hex
      `${PANE_NOTICE_PREFIX}68\n69`, // newline inside the hex
      `${PANE_NOTICE_PREFIX} ${hex}`, // leading whitespace inside the hex
      encodePaneNotice("hello human"), // decoded text is not a notice
      encodePaneNotice(""), // decoded text is empty
      encodePaneNotice(encodePaneNotice(notice)), // decoded exactly once: still an envelope, not a notice
    ]) {
      expect(parseNotice(bad)).toBeUndefined();
    }
  });
});

describe("plan pointer codec", () => {
  const nonce = "0123456789abcdef0123456789abcdef";
  const hash = "a".repeat(64);
  const base: PlanPointer = { runId: "sub-a3f1", nonce, at: 1700000000123, hash };
  const makeDir = (runId = "sub-a3f1") => {
    const root = mkdtempSync(join(tmpdir(), "plan-pointer-"));
    const dir = join(root, runId);
    mkdirSync(dir, { recursive: true });
    return { root, dir };
  };
  const writeReports = (dir: string, lines: string[]) => writeFileSync(reportsPath(dir), lines.join("\n") + "\n");
  const reportLine = (at: number, message: string) => JSON.stringify({ at, message });

  const TAIL_BYTES = 1024 * 1024;
  test("plan pointer: formatPlanPointer round-trips without reroute as strict JSON under the 240-byte cap", () => {
    const formatted = formatPlanPointer(base);
    expect(formatted).toBe(`${PLAN_POINTER_PREFIX}${JSON.stringify({ runId: base.runId, nonce: base.nonce, at: base.at, hash: base.hash })}`);
    expect(Buffer.byteLength(formatted!, "utf8")).toBeLessThanOrEqual(240);
    expect(parseIncomingNotice(encodePaneNotice(formatted!))).toEqual({ kind: "plan-pointer", pointer: base });
    expect(parseNotice(encodePaneNotice(formatted!))).toBeUndefined();
  });

  test("plan pointer: formatPlanPointer refuses a reroute pointer over the 240-byte cap", () => {
    const pointer: PlanPointer = { ...base, reroute: { parentAgent: "worker", parentRunId: "sub-96ba", deliveredTo: "orchestrator" } };
    // The reroute JSON pushes the raw pointer past 240 bytes, so the producer refuses it;
    // parseIncomingNotice still accepts a hand-built one (see the acceptance test below).
    expect(Buffer.byteLength(PLAN_POINTER_PREFIX + JSON.stringify(pointer), "utf8")).toBeGreaterThan(240);
    expect(formatPlanPointer(pointer)).toBeUndefined();
  });

  test("plan pointer: formatPlanPointer rejects bad run id, nonce, at and hash", () => {
    expect(formatPlanPointer({ ...base, runId: "sub-ZZZZ" })).toBeUndefined();
    expect(formatPlanPointer({ ...base, nonce: "0123" })).toBeUndefined();
    expect(formatPlanPointer({ ...base, nonce: nonce.toUpperCase() })).toBeUndefined();
    for (const at of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1700000000123", Number.NaN] as unknown[]) {
      expect(formatPlanPointer({ ...base, at: at as number })).toBeUndefined();
    }
    expect(formatPlanPointer({ ...base, hash: "A".repeat(64) })).toBeUndefined();
    expect(formatPlanPointer({ ...base, hash: "a".repeat(63) })).toBeUndefined();
    expect(formatPlanPointer({ ...base, hash: "g".repeat(64) })).toBeUndefined();
  });

  test("plan pointer: formatPlanPointer rejects reroute unless deliveredTo is orchestrator with valid parent ids", () => {
    expect(formatPlanPointer({ ...base, reroute: { parentAgent: "worker", parentRunId: "sub-96ba", deliveredTo: "lead sub-1234" } })).toBeUndefined();
    expect(formatPlanPointer({ ...base, reroute: { parentAgent: "Worker", parentRunId: "sub-96ba", deliveredTo: "orchestrator" } })).toBeUndefined();
    expect(formatPlanPointer({ ...base, reroute: { parentAgent: "worker", parentRunId: "sub-zzzz", deliveredTo: "orchestrator" } })).toBeUndefined();
  });

  test("plan pointer: formatPlanPointer enforces the 240-byte raw cap", () => {
    const reroute: PlanPointer["reroute"] = { parentAgent: "worker", parentRunId: "sub-96ba", deliveredTo: "orchestrator" };
    // A long run id is impossible (fixed shape), so the cap bites via a reroute
    // that pushes the strict JSON past 240 bytes: pad via a long parent agent.
    const long = { ...base, reroute: { ...reroute, parentAgent: "w".repeat(31) } };
    const formatted = formatPlanPointer(long);
    expect(formatted).toBeUndefined();
    // The no-reroute form always fits the smallest (darwin, 512) encoded budget:
    const plain = formatPlanPointer(base)!;
    expect(Buffer.byteLength(encodePaneNotice(plain), "utf8")).toBeLessThanOrEqual(512);
  });

  test("plan pointer: parseIncomingNotice accepts a reroute pointer the producer cap would refuse", () => {
    // The producer cap keeps emitted pointers darwin-sized; the consumer
    // accepts a valid reroute pointer that arrived over a larger budget.
    const pointer: PlanPointer = { ...base, reroute: { parentAgent: "worker", parentRunId: "sub-96ba", deliveredTo: "orchestrator" } };
    expect(formatPlanPointer(pointer)).toBeUndefined();
    const manual = `${PLAN_POINTER_PREFIX}${JSON.stringify(pointer)}`;
    expect(Buffer.byteLength(manual, "utf8")).toBeGreaterThan(240);
    expect(parseIncomingNotice(encodePaneNotice(manual))).toEqual({ kind: "plan-pointer", pointer });
  });

  test("plan pointer: parseIncomingNotice distinguishes malformed outer hex from invalid pointer grammar", () => {
    expect(parseIncomingNotice(`${PANE_NOTICE_PREFIX}zz`)).toEqual({ kind: "not-a-notice" });
    expect(parseIncomingNotice(`${PANE_NOTICE_PREFIX}ff`)).toEqual({ kind: "not-a-notice" });
    expect(parseIncomingNotice(encodePaneNotice("hello human"))).toEqual({ kind: "not-a-notice" });
    expect(parseIncomingNotice(encodePaneNotice(`${PLAN_POINTER_PREFIX}{not json`))).toEqual({ kind: "invalid-plan-pointer" });
    expect(parseIncomingNotice(encodePaneNotice(`${PLAN_POINTER_PREFIX}${JSON.stringify({ runId: "bad", nonce, at: 1, hash })}`))).toEqual({ kind: "invalid-plan-pointer" });
    expect(parseIncomingNotice(encodePaneNotice(`${PLAN_POINTER_PREFIX}${JSON.stringify({ ...base, extra: 1 })}`))).toEqual({ kind: "invalid-plan-pointer" });
    expect(parseIncomingNotice(encodePaneNotice(`${PLAN_POINTER_PREFIX}${JSON.stringify({ ...base, reroute: { parentAgent: "worker", parentRunId: "sub-96ba", deliveredTo: "lead sub-1234" } })}`))).toEqual({ kind: "invalid-plan-pointer" });
    // A plain (unencoded) pointer is not a notice at all.
    expect(parseIncomingNotice(`${PLAN_POINTER_PREFIX}${JSON.stringify(base)}`)).toEqual({ kind: "not-a-notice" });
  });

  test("plan pointer: parseIncomingNotice keeps ordinary notices (plain and encoded) unchanged", () => {
    const plain = formatNotice("sub-a3f1", "worker", "report", "hello");
    expect(parseIncomingNotice(plain)).toEqual({ kind: "notice", notice: parseNotice(plain) });
    expect(parseIncomingNotice(encodePaneNotice(plain))).toEqual({ kind: "notice", notice: parseNotice(plain) });
    expect(parseIncomingNotice("hello human")).toEqual({ kind: "not-a-notice" });
  });

  test("plan pointer: planBodyHash hashes exact UTF-8 before trimming, including Unicode", () => {
    expect(planBodyHash("  héllo 🌍 \n")).toBe(createHash("sha256").update("  héllo 🌍 \n", "utf8").digest("hex"));
    expect(planBodyHash("héllo")).not.toBe(planBodyHash(" héllo"));
    expect(planBodyHash("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });

  test("plan pointer: readPlanPointerReport selects the highest-index matching report", () => {
    const { dir } = makeDir();
    const at = 1700000000123;
    const message = "# Plan\nstep one";
    writeReports(dir, [
      reportLine(at, "older unrelated"),
      reportLine(at, message),
      reportLine(at, message),
      reportLine(at + 1, message),
      reportLine(at, "newer unrelated"),
    ]);
    const pointer = { runId: "sub-a3f1", nonce, at, hash: planBodyHash(message) };
    expect(readPlanPointerReport(dir, pointer)).toEqual({ at, message });
    // A pointer whose hash matches no report at that timestamp finds nothing.
    expect(readPlanPointerReport(dir, { ...pointer, hash: "b".repeat(64) })).toBeUndefined();
    // A pointer for a different run id / dir basename finds nothing.
    expect(readPlanPointerReport(dir, { ...pointer, runId: "sub-9999" })).toBeUndefined();
  });

  test("plan pointer: readPlanPointerReport keeps a report exactly at the bounded-tail line boundary", () => {
    const { dir } = makeDir();
    const at = base.at;
    const overhead = Buffer.byteLength(reportLine(at, ""));
    const message = "z".repeat(TAIL_BYTES - 1 - overhead);
    const target = reportLine(at, message);
    expect(Buffer.byteLength(target) + 1).toBe(TAIL_BYTES);
    const prefix = reportLine(at - 1, "f".repeat(100));
    writeReports(dir, [prefix, target]);
    const raw = readFileSync(reportsPath(dir));
    const start = raw.length - TAIL_BYTES;
    expect(start).toBe(Buffer.byteLength(prefix) + 1);
    expect(raw[start - 1]).toBe(10);
    const pointer = { runId: "sub-a3f1", nonce, at, hash: planBodyHash(message) };
    expect(readPlanPointerReport(dir, pointer)?.message).toBe(message);
  });

  test("plan pointer: readPlanPointerReport discards a partial UTF-8 line only when the preceding byte is not a newline", () => {
    const { dir } = makeDir();
    const at = base.at;
    const targetMessage = "target";
    const target = reportLine(at, targetMessage);
    const targetLen = Buffer.byteLength(target);
    const overhead = Buffer.byteLength(reportLine(at, ""));
    const asciiLen = 100;
    const desiredStart = overhead + asciiLen - 1;
    const prefixJsonLen = TAIL_BYTES + desiredStart - targetLen - 2;
    const prefixMessageLen = prefixJsonLen - overhead;
    const restLen = prefixMessageLen - asciiLen - 2;
    expect(restLen).toBeGreaterThan(0);
    const prefixMessage = "a".repeat(asciiLen) + "é" + "b".repeat(restLen);
    const prefix = reportLine(at - 1, prefixMessage);
    expect(Buffer.byteLength(prefix)).toBe(prefixJsonLen);
    writeReports(dir, [prefix, target]);
    const raw = readFileSync(reportsPath(dir));
    const start = raw.length - TAIL_BYTES;
    expect(start).toBe(desiredStart);
    expect(raw[start - 1]).toBe(0xc3);
    expect(raw[start]).toBe(0xa9);
    const pointer = { runId: "sub-a3f1", nonce, at, hash: planBodyHash(targetMessage) };
    expect(readPlanPointerReport(dir, pointer)?.message).toBe(targetMessage);
  });
  test("plan pointer: a NUL in the report message round-trips against the original hash", () => {
    const { dir } = makeDir();
    const message = "before\0after";
    const at = 43;
    writeReports(dir, [reportLine(at, message)]);
    const pointer = { runId: "sub-a3f1", nonce, at, hash: planBodyHash(message) };
    expect(readPlanPointerReport(dir, pointer)?.message).toBe(message);
    expect(planBodyHash(message)).not.toBe(planBodyHash(message.replaceAll("\0", "\uFFFD")));
  });

  test("plan pointer: readPlanPointerReport fails closed on missing, corrupt and non-matching files", () => {
    const { dir } = makeDir();
    const pointer = { runId: "sub-a3f1", nonce, at: 42, hash: planBodyHash("x") };
    expect(readPlanPointerReport(dir, pointer)).toBeUndefined(); // missing reports.jsonl
    writeFileSync(reportsPath(dir), "not json\n{broken\n");
    expect(readPlanPointerReport(dir, pointer)).toBeUndefined();
    writeReports(dir, [reportLine(42, "other")]);
    expect(readPlanPointerReport(dir, pointer)).toBeUndefined();
    expect(readPlanPointerReport(join(tmpdir(), "no-such-dir-sub-a3f1"), pointer)).toBeUndefined();
  });

  test("plan pointer: readPlanPointerReport refuses a symlinked run directory", () => {
    if (!CAN_SYMLINK) return;
    const { root, dir } = makeDir();
    const at = 42;
    writeReports(dir, [reportLine(at, "via link")]);
    const link = join(root, "sub-a3f1-link-target");
    symlinkSync(dir, link);
    // The link's basename does not match the pointer run id either; use a
    // second link named after the run id to isolate the symlink leg.
    const linkedDir = join(root, "sub-a3f1");
    // `dir` already occupies that name under root, so place the link in a fresh root.
    const root2 = mkdtempSync(join(tmpdir(), "plan-pointer-link-"));
    symlinkSync(dir, join(root2, "sub-a3f1"));
    expect(readPlanPointerReport(join(root2, "sub-a3f1"), { runId: "sub-a3f1", nonce, at, hash: planBodyHash("via link") })).toBeUndefined();
    expect(link).toBeTruthy();
  });

  test("plan pointer: readPlanPointerReport refuses a symlinked reports file and a FIFO", () => {
    if (!CAN_SYMLINK) return;
    const { dir } = makeDir();
    const at = 42;
    const real = join(dir, "real.jsonl");
    writeFileSync(real, reportLine(at, "via link") + "\n");
    symlinkSync(real, reportsPath(dir));
    expect(readPlanPointerReport(dir, { runId: "sub-a3f1", nonce, at, hash: planBodyHash("via link") })).toBeUndefined();
    rmSync(reportsPath(dir));
    const mkfifo = spawnSync("mkfifo", [reportsPath(dir)]);
    if (mkfifo.status !== 0) return; // no mkfifo on this platform
    expect(readPlanPointerReport(dir, { runId: "sub-a3f1", nonce, at, hash: planBodyHash("via link") })).toBeUndefined();
  });
});

describe("rerouted notices", () => {
  const reroute = { parentAgent: "worker", parentRunId: "sub-96ba", deliveredTo: "orchestrator" };

  test("formatNotice with a reroute emits the exact marker", () => {
    expect(
      formatNotice("sub-9331", "reviewer", "report", "found X", reroute),
    ).toBe(
      "[subagent sub-9331 (reviewer) report] [rerouted: addressed to parent worker sub-96ba, which has finished; delivered to ancestor orchestrator] found X",
    );
  });

  test("parseNotice round-trips the reroute fields", () => {
    expect(parseNotice(formatNotice("sub-9331", "reviewer", "report", "found X", reroute))).toEqual({
      runId: "sub-9331",
      agent: "reviewer",
      kind: "report",
      text: "found X",
      reroute,
    });
  });

  test("a rerouted bare done has an empty text", () => {
    const parsed = parseNotice(formatNotice("sub-9331", "reviewer", "done", "", reroute))!;
    expect(parsed.text).toBe("");
    expect(parsed.reroute).toEqual(reroute);
  });

  test("a reroute to a named ancestor round-trips", () => {
    const parsed = parseNotice(
      formatNotice("sub-9331", "reviewer", "report", "m", {
        ...reroute,
        deliveredTo: "lead sub-1234",
      }),
    )!;
    expect(parsed.reroute?.deliveredTo).toBe("lead sub-1234");
    expect(parsed.text).toBe("m");
  });

  test("a normal notice has no reroute key", () => {
    const parsed = parseNotice(formatNotice("sub-9331", "reviewer", "done"))!;
    expect(parsed).not.toHaveProperty("reroute");
  });

  test("formatNotice without a reroute is unchanged", () => {
    expect(formatNotice("sub-9331", "reviewer", "report", "m")).toBe("[subagent sub-9331 (reviewer) report] m");
  });

  test("the reroute marker alone is not a notice", () => {
    expect(
      parseNotice(
        "[rerouted: addressed to parent worker sub-96ba, which has finished; delivered to ancestor orchestrator] hi",
      ),
    ).toBeUndefined();
  });

  test("a malformed marker stays in the text", () => {
    const parsed = parseNotice("[subagent sub-9331 (reviewer) report] [rerouted: by someone] x")!;
    expect(parsed.text).toBe("[rerouted: by someone] x");
    expect(parsed).not.toHaveProperty("reroute");
  });
});

// ---------------------------------------------------------------------------
// errorPayload — the failure-path parse
// ---------------------------------------------------------------------------

describe("errorPayload", () => {
  // Regression: herdr prints refusals on stderr with a non-zero exit, so the
  // catch branch used to discard the code and report only "herdr exited 1".
  // That flattening is what disguised agent_name_taken as a launch timeout.
  test("extracts the code from a herdr refusal document", () => {
    const raw = JSON.stringify({ id: "cli:agent:start", error: { code: "agent_name_taken", message: "in use" } });
    expect(errorPayload(raw)?.code).toBe("agent_name_taken");
  });

  test("keeps the whole document, not just the code", () => {
    const raw = JSON.stringify({ id: "x", error: { code: "invalid_agent_name" } });
    expect(errorPayload(raw)?.data.id).toBe("x");
  });

  // The contract that protects real failures: a crash must never be mistaken
  // for a structured refusal, or a genuine problem would stop the launch with
  // a code it should have reported verbatim.
  test("does not mistake a crash or non-herdr output for a refusal", () => {
    for (const raw of [
      undefined,
      "",
      "   ",
      "Killed",
      "error: out of memory",
      "herdr: command not found",
      "<html>502</html>",
      "null",
      "[]",
      '"a string"',
      "42",
      JSON.stringify({ id: "x", result: { ok: true } }), // a success document
      JSON.stringify({ id: "x" }), // no error key
      JSON.stringify({ error: "not an object" }),
      JSON.stringify({ error: null }),
      JSON.stringify({ error: [] }), // an array is not a refusal
    ]) {
      expect(errorPayload(raw)).toBeUndefined();
    }
  });

  test("falls back to message, then a placeholder, when code is absent", () => {
    expect(errorPayload(JSON.stringify({ error: { message: "boom" } }))?.code).toBe("boom");
    expect(errorPayload(JSON.stringify({ error: { detail: "?" } }))?.code).toBe("herdr_error");
  });
});

// ---------------------------------------------------------------------------
// launchAttempt — name refusals vs genuine failures
// ---------------------------------------------------------------------------

/** A launcher whose `startAgent` fails with one herdr code, recording cleanup. */
const instantReadiness: PromptReadinessFactory = () => ({
  attach: async () => ({ ok: true }),
  wait: async () => ({ status: "ready" }),
  close: async () => undefined,
});

function stubLauncher(startError: string | null, closed: string[] = []): Launcher {
  return {
    createChildPane: async () => ({ paneId: "w9:p1", tabId: "w9:t1" }),
    renamePane: async () => true,
    startAgent: async () => ({ ok: startError === null, error: startError }),
    closePane: async (paneId: string) => {
      closed.push(paneId);
      return true;
    },
    createPromptReadiness: instantReadiness,
  };
}

const stubAgent = {
  name: "librarian",
  description: "d",
  promptBody: "b",
  filePath: "librarian.md",
} as Parameters<typeof launchAttempt>[0];

const stubRec = { runId: "sub-9622", agent: "librarian", task: "t", cwd: "/tmp", status: "running", startedAt: 0 } as Parameters<typeof launchAttempt>[1];

/** The chain every direct `launchAttempt` call in this suite hands the child. */
const stubChain = ["openai/gpt-5.6-sol", "qwen/qwen3.8-27b"];
describe("launchAttempt name refusals vs genuine failures", () => {
  // Regression: a name refusal is not model-specific, so it must not be read
  // as a dead fleet; it is one actionable error, not a broken model.
  test("a name collision is a clean rejection, so it is not read as a dead model", async () => {
    const out = await launchAttempt(stubAgent, stubRec, "/tmp", "/tmp/p.md", stubLauncher("agent_name_taken"), stubChain);
    expect(out.ok).toBe(false);
    expect(out.paneId).toBeUndefined();
  });

  test("a malformed name is a clean rejection too", async () => {
    const out = await launchAttempt(stubAgent, stubRec, "/tmp", "/tmp/p.md", stubLauncher("invalid_agent_name"), stubChain);
    expect(out.ok).toBe(false);
    expect(out.paneId).toBeUndefined();
  });

  // The remedies must stay distinct: `herdr agent list` is a dead end for a
  // malformed name, and collapsing the two codes into one message would repeat
  // the flattening this change exists to undo.
  test("each code gets its own remedy, and names the code", async () => {
    const taken = await launchAttempt(stubAgent, stubRec, "/tmp", "/tmp/p.md", stubLauncher("agent_name_taken"), stubChain);
    const invalid = await launchAttempt(stubAgent, stubRec, "/tmp", "/tmp/p.md", stubLauncher("invalid_agent_name"), stubChain);
    expect(taken.error).toContain("agent_name_taken");
    expect(taken.error).toContain("herdr agent list");
    expect(invalid.error).toContain("invalid_agent_name");
    expect(invalid.error).not.toContain("herdr agent list");
  });

  test("the scoped name is what herdr was asked for, and what the error names", async () => {
    let asked: string | undefined;
    const l = stubLauncher("agent_name_taken");
    l.startAgent = async (name: string) => {
      asked = name;
      return { ok: false, error: "agent_name_taken" };
    };
    const out = await launchAttempt(stubAgent, stubRec, "/tmp", "/tmp/p.md", l, stubChain);
    expect(asked).toBe("librarian-sub-9622");
    expect(out.error).toContain("librarian-sub-9622");
  });

  // A name refusal means herdr never ran pi, so the pane holds no scrollback
  // and must not be retained as "evidence".
  test("a name refusal always closes its pane", async () => {
    const closed: string[] = [];
    await launchAttempt(stubAgent, stubRec, "/tmp", "/tmp/p.md", stubLauncher("agent_name_taken", closed), stubChain);
    expect(closed).toEqual(["w9:p1"]);
  });

  // A refusal-closed pane must never be reported back, or a later cleanup path
  // could try to close it a second time.
  test("a name refusal reports no pane id", async () => {
    const out = await launchAttempt(stubAgent, stubRec, "/tmp", "/tmp/p.md", stubLauncher("agent_name_taken"), stubChain);
    expect(out.paneId).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// launchAttempt — the runtime fallback chain handoff
// ---------------------------------------------------------------------------

/** A launcher that succeeds, recording the env and argv it was handed. */
function recordingLauncher(): {
  launcher: Launcher;
  env: () => Record<string, string> | undefined;
  argv: () => string[] | undefined;
} {
  let seenEnv: Record<string, string> | undefined;
  let seenArgv: string[] | undefined;
  const launcher: Launcher = {
    createChildPane: async (_cwd: string, _label: string, env?: Record<string, string>) => {
      seenEnv = env;
      return { paneId: "w9:p1", tabId: "w9:t1" };
    },
    renamePane: async () => true,
    startAgent: async (_name: string, _paneId: string, argv: string[]) => {
      seenArgv = argv;
      return { ok: true, error: null };
    },
    closePane: async () => true,
    createPromptReadiness: instantReadiness,
  };
  return { launcher, env: () => seenEnv, argv: () => seenArgv };
}

describe("launchAttempt fallback chain handoff", () => {
  const chain = stubChain;
  test("a child with a chain launches on the router, with the chain in its env", async () => {
    // The two halves must agree: launching on `fallback/auto` without the chain
    // would register a router with nothing to route between, and the chain
    // without the router would never be consulted.
    const r = recordingLauncher();
    const out = await launchAttempt(
      stubAgent,
      stubRec,
      "/tmp",
      "/tmp/p.md",
      r.launcher,
      chain,
    );
    expect(out.ok).toBe(true);
    expect(r.env()?.PI_FALLBACK_CHAIN).toBe("openai/gpt-5.6-sol,qwen/qwen3.8-27b");
    const argv = r.argv()!;
    expect(argv[argv.indexOf("--model") + 1]).toBe("fallback/auto");
  });

  test("preparePane runs after renamePane and before startAgent", async () => {
    // The Pi-Bolt shim must be on the pane shell's PATH before herdr types `pi`.
    const calls: string[] = [];
    const r = recordingLauncher();
    const launcher: Launcher = {
      ...r.launcher,
      renamePane: async () => (calls.push("rename"), true),
      preparePane: async () => void calls.push("prepare"),
      startAgent: async (...a) => (calls.push("start"), r.launcher.startAgent(...a)),
    };
    await launchAttempt(stubAgent, stubRec, "/tmp", "/tmp/p.md", launcher, chain);
    expect(calls).toEqual(["rename", "prepare", "start"]);
  });

  test("with no chain the child still launches on the router, and no chain var crosses", async () => {
    // `spawnRun` refuses a chain-less agent before any pane, so this is the
    // degenerate direct call: the model is always the router, and only a
    // non-empty chain sets the env var.
    const r = recordingLauncher();
    await launchAttempt(stubAgent, stubRec, "/tmp", "/tmp/p.md", r.launcher, []);
    expect(r.env()?.PI_FALLBACK_CHAIN).toBeUndefined();
    const argv = r.argv()!;
    expect(argv[argv.indexOf("--model") + 1]).toBe("fallback/auto");
  });

  test("a single unpinned chain sets the env var and launches on the router", async () => {
    // A one-model chain is a legal chain: the child launches on the router and
    // the chain crosses, because a child without the router cannot resolve
    // `fallback/auto`.
    const r = recordingLauncher();
    await launchAttempt(stubAgent, stubRec, "/tmp", "/tmp/p.md", r.launcher, ["openai/gpt-5.6-sol"]);
    expect(r.env()?.PI_FALLBACK_CHAIN).toBe("openai/gpt-5.6-sol");
    const argv = r.argv()!;
    expect(argv[argv.indexOf("--model") + 1]).toBe("fallback/auto");
  });

  test("a one-entry pinned chain launches on the router, with the pin in its env", async () => {
    // The pin can only be applied at route time, so the single pinned model
    // gets the same treatment as a multi-model chain.
    const r = recordingLauncher();
    await launchAttempt(
      stubAgent,
      stubRec,
      "/tmp",
      "/tmp/p.md",
      r.launcher,
      ["openai/gpt-5.6-sol|high"],
    );
    expect(r.env()?.PI_FALLBACK_CHAIN).toBe("openai/gpt-5.6-sol|high");
    const argv = r.argv()!;
    expect(argv[argv.indexOf("--model") + 1]).toBe("fallback/auto");
  });

  test("the chain never displaces the run identity or lineage env", async () => {
    // Regression guard: the chain is an addition, and the vars the handshake
    // and the cycle check depend on must survive it.
    const r = recordingLauncher();
    await launchAttempt(stubAgent, stubRec, "/tmp", "/tmp/p.md", r.launcher, chain);
    const env = r.env()!;
    expect(env.PI_SUBAGENT_RUN_ID).toBe("sub-9622");
    expect(env.PI_SUBAGENT_AGENT).toBe("librarian");
    expect(env.PI_SUBAGENT_LINEAGE).toContain("librarian");
  });

  // A genuine launch failure keeps its pane for a human to read: with one
  // launch attempt, the pane *is* the evidence.
  test("a genuine launch failure keeps its pane for evidence", async () => {
    const closed: string[] = [];
    const out = await launchAttempt(stubAgent, stubRec, "/tmp", "/tmp/p.md", stubLauncher("timeout", closed), stubChain);
    expect(out.ok).toBe(false);
    expect(out.paneId).toBe("w9:p1");
    expect(closed).toEqual([]);
    expect(out.error).toContain("did not become interactive");
    expect(out.error).toContain("timeout");
  });

  test("no pane at all reports no pane id: there is nothing to keep", async () => {
    const l = stubLauncher(null);
    l.createChildPane = async () => null;
    const out = await launchAttempt(stubAgent, stubRec, "/tmp", "/tmp/p.md", l, stubChain);
    expect(out.ok).toBe(false);
    expect(out.paneId).toBeUndefined();
  });

  test("a successful start reports the pane and tab it got", async () => {
    const out = await launchAttempt(stubAgent, stubRec, "/tmp", "/tmp/p.md", stubLauncher(null), stubChain);
    expect(out).toMatchObject({ ok: true, paneId: "w9:p1", tabId: "w9:t1" });
  });
});

// ---------------------------------------------------------------------------
// launchAttempt — per-launch environment handoff
// ---------------------------------------------------------------------------

describe("launchAttempt environment handoff", () => {
  const withParentEnv = async (run: () => Promise<void>) => {
    const prevRemoteEnv = process.env[ENV_VAR];
    const prevRemoteCwd = process.env.PI_REMOTE_CWD;
    try {
      process.env[ENV_VAR] = "dev";
      process.env.PI_REMOTE_CWD = '{"dev":"/srv/dev","prod":"/srv/prod"}';
      await run();
    } finally {
      if (prevRemoteEnv === undefined) delete process.env[ENV_VAR];
      else process.env[ENV_VAR] = prevRemoteEnv;
      if (prevRemoteCwd === undefined) delete process.env.PI_REMOTE_CWD;
      else process.env.PI_REMOTE_CWD = prevRemoteCwd;
    }
  };

  test("a record's admitted environment overrides the parent's published value", async () => {
    await withParentEnv(async () => {
      const r = recordingLauncher();
      const out = await launchAttempt(stubAgent, { ...stubRec, environment: "prod" }, "/tmp", "/tmp/p.md", r.launcher, stubChain);
      expect(out.ok).toBe(true);
      expect(r.env()?.[ENV_VAR]).toBe("prod");
      expect(r.env()?.PI_REMOTE_CWD).toBe('{"dev":"/srv/dev","prod":"/srv/prod"}');
    });
  });

  test("a legacy record without an environment inherits the parent's published value", async () => {
    await withParentEnv(async () => {
      const r = recordingLauncher();
      const out = await launchAttempt(stubAgent, stubRec, "/tmp", "/tmp/p.md", r.launcher, stubChain);
      expect(out.ok).toBe(true);
      expect(r.env()?.[ENV_VAR]).toBe("dev");
    });
  });

  test("an explicit local environment on the record stamps local", async () => {
    await withParentEnv(async () => {
      const r = recordingLauncher();
      const out = await launchAttempt(stubAgent, { ...stubRec, environment: LOCAL_ENV }, "/tmp", "/tmp/p.md", r.launcher, stubChain);
      expect(out.ok).toBe(true);
      expect(r.env()?.[ENV_VAR]).toBe(LOCAL_ENV);
    });
  });

  test("a non-string environment on the record falls back to the parent's published value", async () => {
    await withParentEnv(async () => {
      const r = recordingLauncher();
      const rec = { ...stubRec, environment: 42 } as unknown as typeof stubRec;
      const out = await launchAttempt(stubAgent, rec, "/tmp", "/tmp/p.md", r.launcher, stubChain);
      expect(out.ok).toBe(true);
      expect(r.env()?.[ENV_VAR]).toBe("dev");
    });
  });
});

// ---------------------------------------------------------------------------
// launchAttempt — prompt readiness lifecycle
// ---------------------------------------------------------------------------

describe("launchAttempt root session handoff", () => {
  test("launchAttempt forwards an explicit rootSessionId to the child env", async () => {
    const r = recordingLauncher();
    const out = await launchAttempt(
      stubAgent,
      stubRec,
      "/tmp",
      "/tmp/p.md",
      r.launcher,
      stubChain,
      undefined,
      "root-explicit",
    );
    expect(out.ok).toBe(true);
    expect(r.env()?.[ROOT_SESSION_ENV]).toBe("root-explicit");
  });

  test("launchAttempt falls back to the record's rootSessionId", async () => {
    const r = recordingLauncher();
    const out = await launchAttempt(
      stubAgent,
      { ...stubRec, rootSessionId: "root-nested" },
      "/tmp",
      "/tmp/p.md",
      r.launcher,
      stubChain,
    );
    expect(out.ok).toBe(true);
    expect(r.env()?.[ROOT_SESSION_ENV]).toBe("root-nested");
  });
});

describe("launchAttempt prompt readiness", () => {
  function makeFakeReadiness(
    events: string[],
    opts: {
      attach?: (signal?: AbortSignal) => Promise<{ ok: true } | { ok: false; code: string; error: string }>;
      wait?: (signal?: AbortSignal) => Promise<{ status: "ready" } | { status: "timeout" } | { status: "aborted" }>;
    } = {},
  ) {
    let closed = 0;
    return {
      factory: (paneId: string) => ({
        attach: async (signal?: AbortSignal) => {
          events.push(`attach:${paneId}`);
          return opts.attach ? opts.attach(signal) : { ok: true as const };
        },
        wait: async (signal?: AbortSignal) => {
          events.push(`wait:${paneId}`);
          return opts.wait ? opts.wait(signal) : { status: "ready" as const };
        },
        close: async () => {
          closed += 1;
          events.push(`close:${paneId}`);
        },
      }),
      closedCount: () => closed,
    };
  }

  test("attaches before startAgent, waits before returning ok, and closes on success", async () => {
    const events: string[] = [];
    const readiness = makeFakeReadiness(events);
    const r = recordingLauncher();
    const launcher = {
      ...r.launcher,
      preparePane: async (paneId: string) => {
        events.push(`prepare:${paneId}`);
      },
      startAgent: async (name: string, paneId: string, argv: string[]) => {
        events.push(`start:${paneId}`);
        return r.launcher.startAgent(name, paneId, argv);
      },
      createPromptReadiness: readiness.factory,
    } as Launcher;

    const out = await launchAttempt(stubAgent, stubRec, "/tmp", "/tmp/p.md", launcher, stubChain);
    expect(out).toMatchObject({ ok: true, paneId: "w9:p1", tabId: "w9:t1" });
    expect(events).toEqual(["prepare:w9:p1", "attach:w9:p1", "start:w9:p1", "wait:w9:p1", "close:w9:p1"]);
    expect(readiness.closedCount()).toBe(1);
  });

  test("closes readiness on startAgent refusal without waiting", async () => {
    const events: string[] = [];
    const closedPanes: string[] = [];
    const readiness = makeFakeReadiness(events);
    const launcher = {
      ...stubLauncher("agent_name_taken", closedPanes),
      createPromptReadiness: readiness.factory,
    } as Launcher;

    const out = await launchAttempt(stubAgent, stubRec, "/tmp", "/tmp/p.md", launcher, stubChain);
    expect(out.ok).toBe(false);
    expect(out.paneId).toBeUndefined();
    expect(closedPanes).toEqual(["w9:p1"]);
    expect(events).toEqual(["attach:w9:p1", "close:w9:p1"]);
  });

  test("attach failure does not call startAgent, keeps pane evidence, and closes readiness", async () => {
    const events: string[] = [];
    const closedPanes: string[] = [];
    const readiness = makeFakeReadiness(events, {
      attach: async () => ({ ok: false, code: "endpoint_unavailable", error: "herdr pipe endpoint unavailable" }),
    });
    const base = stubLauncher(null, closedPanes);
    const launcher = {
      ...base,
      startAgent: async (...args: Parameters<Launcher["startAgent"]>) => {
        events.push("start");
        return base.startAgent(...args);
      },
      createPromptReadiness: readiness.factory,
    } as Launcher;

    const out = await launchAttempt(stubAgent, stubRec, "/tmp", "/tmp/p.md", launcher, stubChain);
    expect(out.ok).toBe(false);
    expect(out.paneId).toBe("w9:p1");
    expect(out.tabId).toBe("w9:t1");
    expect(out.error).toContain("herdr pipe endpoint unavailable");
    expect(closedPanes).toEqual([]);
    expect(events).toEqual(["attach:w9:p1", "close:w9:p1"]);
  });

  test("readiness timeout returns failure with kept pane and closes readiness", async () => {
    const events: string[] = [];
    const closedPanes: string[] = [];
    const readiness = makeFakeReadiness(events, {
      wait: async () => ({ status: "timeout" }),
    });
    const launcher = {
      ...stubLauncher(null, closedPanes),
      createPromptReadiness: readiness.factory,
    } as Launcher;

    const out = await launchAttempt(stubAgent, stubRec, "/tmp", "/tmp/p.md", launcher, stubChain);
    expect(out.ok).toBe(false);
    expect(out.paneId).toBe("w9:p1");
    expect(out.tabId).toBe("w9:t1");
    expect(out.error).toContain("did not become ready for prompts");
    expect(closedPanes).toEqual([]);
    expect(events).toEqual(["attach:w9:p1", "wait:w9:p1", "close:w9:p1"]);
  });

  test("abort signal propagates to readiness wait and closes readiness", async () => {
    const events: string[] = [];
    const ac = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    const readiness = makeFakeReadiness(events, {
      wait: async (signal?: AbortSignal) => {
        receivedSignal = signal;
        return { status: "aborted" };
      },
    });
    const launcher = {
      ...stubLauncher(null),
      createPromptReadiness: readiness.factory,
    } as Launcher;

    ac.abort();
    const out = await (launchAttempt as (...args: unknown[]) => Promise<Awaited<ReturnType<typeof launchAttempt>>>)(
      stubAgent,
      stubRec,
      "/tmp",
      "/tmp/p.md",
      launcher,
      stubChain,
      ac.signal,
    );
    expect(out.ok).toBe(false);
    expect(out.paneId).toBe("w9:p1");
    expect(receivedSignal).toBe(ac.signal);
    expect(events).toEqual(["attach:w9:p1", "wait:w9:p1", "close:w9:p1"]);
  });

  test("factory throw returns structured failure with kept pane and skips startAgent", async () => {
    const events: string[] = [];
    const closedPanes: string[] = [];
    const base = stubLauncher(null, closedPanes);
    const launcher = {
      ...base,
      startAgent: async (...args: Parameters<Launcher["startAgent"]>) => {
        events.push("start");
        return base.startAgent(...args);
      },
      createPromptReadiness: () => {
        throw new Error("factory boom");
      },
    } as Launcher;

    const out = await launchAttempt(stubAgent, stubRec, "/tmp", "/tmp/p.md", launcher, stubChain);
    expect(out.ok).toBe(false);
    expect(out.paneId).toBe("w9:p1");
    expect(out.tabId).toBe("w9:t1");
    expect(out.error).toContain("factory boom");
    expect(closedPanes).toEqual([]);
    expect(events).toEqual([]);
  });

  test("rejected attach returns structured failure with kept pane and closes readiness", async () => {
    const events: string[] = [];
    const closedPanes: string[] = [];
    const readiness = makeFakeReadiness(events, {
      attach: async () => {
        throw new Error("attach boom");
      },
    });
    const base = stubLauncher(null, closedPanes);
    const launcher = {
      ...base,
      startAgent: async (...args: Parameters<Launcher["startAgent"]>) => {
        events.push("start");
        return base.startAgent(...args);
      },
      createPromptReadiness: readiness.factory,
    } as Launcher;

    const out = await launchAttempt(stubAgent, stubRec, "/tmp", "/tmp/p.md", launcher, stubChain);
    expect(out.ok).toBe(false);
    expect(out.paneId).toBe("w9:p1");
    expect(out.tabId).toBe("w9:t1");
    expect(out.error).toContain("attach boom");
    expect(closedPanes).toEqual([]);
    expect(events).toEqual(["attach:w9:p1", "close:w9:p1"]);
  });

  test("rejected startAgent returns structured failure with kept pane and closes readiness", async () => {
    const events: string[] = [];
    const closedPanes: string[] = [];
    const readiness = makeFakeReadiness(events);
    const launcher = {
      ...stubLauncher(null, closedPanes),
      startAgent: async () => {
        events.push("start");
        throw new Error("start boom");
      },
      createPromptReadiness: readiness.factory,
    } as Launcher;

    const out = await launchAttempt(stubAgent, stubRec, "/tmp", "/tmp/p.md", launcher, stubChain);
    expect(out.ok).toBe(false);
    expect(out.paneId).toBe("w9:p1");
    expect(out.tabId).toBe("w9:t1");
    expect(out.error).toContain("start boom");
    expect(closedPanes).toEqual([]);
    expect(events).toEqual(["attach:w9:p1", "start", "close:w9:p1"]);
  });

  test("rejected wait and failing close return structured failure without rejecting", async () => {
    const events: string[] = [];
    const closedPanes: string[] = [];
    const launcher = {
      ...stubLauncher(null, closedPanes),
      createPromptReadiness: (paneId: string) => ({
        attach: async () => {
          events.push(`attach:${paneId}`);
          return { ok: true as const };
        },
        wait: async () => {
          events.push(`wait:${paneId}`);
          throw new Error("wait boom");
        },
        close: async () => {
          events.push(`close:${paneId}`);
          throw new Error("close boom");
        },
      }),
    } as Launcher;

    const out = await launchAttempt(stubAgent, stubRec, "/tmp", "/tmp/p.md", launcher, stubChain);
    expect(out.ok).toBe(false);
    expect(out.paneId).toBe("w9:p1");
    expect(out.tabId).toBe("w9:t1");
    expect(out.error).toContain("wait boom");
    expect(closedPanes).toEqual([]);
    expect(events).toEqual(["attach:w9:p1", "wait:w9:p1", "close:w9:p1"]);
  });
});

// ---------------------------------------------------------------------------
// prompt-readiness — predicate and controller contract
// ---------------------------------------------------------------------------

describe("prompt readiness (isAgentPromptReady / createPromptReadiness)", () => {
  function makeFakeSocket(opts: {
    subscribed?: boolean;
    callImpl?: (method: string, params?: Record<string, unknown>) => Promise<SocketReply>;
  } = {}) {
    let subscribed = opts.subscribed ?? true;
    let started = false;
    let closed = 0;
    let subscribedSpecs: unknown[] = [];
    const handlers = new Set<(event: HerdrEvent) => void>();
    const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];

    const socket: HerdrSocket = {
      start: () => {
        started = true;
      },
      close: () => {
        closed += 1;
        subscribed = false;
      },
      call: async (method: string, params?: Record<string, unknown>) => {
        calls.push({ method, params });
        if (opts.callImpl) return opts.callImpl(method, params);
        return { ok: true, result: { agent: { agent_status: "idle", interactive_ready: true } } };
      },
      subscribe: (specs) => {
        subscribedSpecs = [...specs];
        return { accepted: specs.length, rejected: [] };
      },
      replace: (specs) => {
        subscribedSpecs = [...specs];
        return { accepted: specs.length, removed: 0, rejected: [] };
      },
      onEvent: (handler) => {
        handlers.add(handler);
        return () => {
          handlers.delete(handler);
        };
      },
      status: () => ({
        endpoint: "pipe",
        subscribed,
        subscriptionCount: subscribedSpecs.length,
        reconnects: 0,
        requests: calls.length,
        cliFallbacks: 0,
        malformedFrames: 0,
        unknownIds: 0,
      }),
    };

    return {
      socket,
      calls,
      emit: (event: HerdrEvent) => {
        for (const h of handlers) h(event);
      },
      setSubscribed: (value: boolean) => {
        subscribed = value;
      },
      handlerCount: () => handlers.size,
      closedCount: () => closed,
      isStarted: () => started,
      subscribedSpecs: () => subscribedSpecs,
    };
  }

  test("isAgentPromptReady rejects idle-only, malformed, and error replies; accepts skipped + non-empty session", () => {
    expect(isAgentPromptReady({ ok: false, code: "timeout" })).toBe(false);
    expect(isAgentPromptReady(null as unknown as SocketReply)).toBe(false);
    expect(isAgentPromptReady(undefined as unknown as SocketReply)).toBe(false);
    expect(isAgentPromptReady({ ok: true, result: null } as unknown as SocketReply)).toBe(false);
    expect(isAgentPromptReady({ ok: true, result: undefined } as unknown as SocketReply)).toBe(false);
    expect(isAgentPromptReady({ ok: true, result: {} })).toBe(false);
    expect(
      isAgentPromptReady({
        ok: true,
        result: { agent: { agent_status: "idle", interactive_ready: true } },
      }, "win32"),
    ).toBe(false);
    expect(
      isAgentPromptReady({
        ok: true,
        result: { agent: { agent_status: "idle", screen_detection_skipped: true } },
      }),
    ).toBe(false);
    expect(
      isAgentPromptReady({
        ok: true,
        result: { agent: { screen_detection_skipped: true, agent_session: { value: "   " } } },
      }),
    ).toBe(false);
    expect(
      isAgentPromptReady({
        ok: true,
        result: { agent: { screen_detection_skipped: false, agent_session: { value: "sess-1" } } },
      }),
    ).toBe(false);
    expect(
      isAgentPromptReady({
        ok: true,
        result: { agent: { agent_status: "idle", interactive_ready: true, agent_session: { value: "sess-1" } } },
      }, "win32"),
    ).toBe(false);
    expect(
      isAgentPromptReady({
        ok: true,
        result: { agent: { agent_status: "idle", interactive_ready: true, screen_detection_skipped: true } },
      }, "win32"),
    ).toBe(false);

    for (const agent of [
      { agent_status: "done", interactive_ready: true },
      { agent_status: "done", interactive_ready: true, agent_session: { value: "sess-1" } },
      { agent_status: "done", interactive_ready: true, screen_detection_skipped: true },
    ]) {
      expect(isAgentPromptReady({ ok: true, result: { agent } }, "win32")).toBe(false);
    }

    expect(
      isAgentPromptReady({
        ok: true,
        result: {
          agent: {
            agent_status: "idle",
            screen_detection_skipped: true,
            agent_session: { value: "sess-abc" },
          },
        },
      }),
    ).toBe(true);
    expect(
      isAgentPromptReady({
        ok: true,
        result: {
          agent: {
            agent_status: "done",
            screen_detection_skipped: true,
            agent_session: { value: "sess-linux" },
          },
        },
      }, "linux"),
    ).toBe(true);
  });

  test("accepts Linux interactive_ready replies regardless of optional metadata", () => {
    const agents = [
      { agent_status: "done", interactive_ready: true },
      { agent_status: "done", interactive_ready: true, agent_session: { value: "sess-linux" } },
      { agent_status: "idle", interactive_ready: true },
      { agent_status: "idle", interactive_ready: true, agent_session: { value: "sess-linux" } },
      { agent_status: "idle", interactive_ready: true, screen_detection_skipped: true },
      {
        agent_status: "idle",
        interactive_ready: true,
        screen_detection_skipped: true,
        agent_session: { value: "sess-linux" },
      },
    ];

    for (const agent of agents) {
      expect(isAgentPromptReady({ ok: true, result: { agent } }, "linux")).toBe(true);
    }
  });

  test("rejects Linux done without interactive_ready without the full cue", () => {
    const agents = [
      { agent_status: "done" },
      { agent_status: "done", agent_session: { value: "sess-linux" } },
      { agent_status: "done", screen_detection_skipped: true },
    ];

    for (const agent of agents) {
      expect(isAgentPromptReady({ ok: true, result: { agent } }, "linux")).toBe(false);
    }
  });

  test("resolves on Linux interactive_ready replies without Windows-only fields", async () => {
    const fake = makeFakeSocket({
      callImpl: async () => ({
        ok: true,
        result: { agent: { agent_status: "idle", interactive_ready: true } },
      }),
    });
    const readiness = createPromptReadiness("w9:p1", {
      env: { HERDR_SOCKET_PATH: "/tmp/herdr-test.sock" },
      platform: "linux",
      createSocket: () => fake.socket,
      readinessTimeoutMs: 30,
    });
    try {
      expect(await readiness.attach()).toEqual({ ok: true });
      expect(await readiness.wait()).toEqual({ status: "ready" });
    } finally {
      await readiness.close();
    }
  });

  test("follows Linux pane.agent_status_changed events and subscribes for them", async () => {
    let releaseFirst!: (reply: SocketReply) => void;
    let probeCount = 0;
    const fake = makeFakeSocket({
      callImpl: () => {
        probeCount += 1;
        if (probeCount === 1) {
          return new Promise<SocketReply>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return Promise.resolve({
          ok: true,
          result: { agent: { agent_status: "idle", interactive_ready: true } },
        });
      },
    });
    const readiness = createPromptReadiness("w9:p1", {
      env: { HERDR_SOCKET_PATH: "/tmp/herdr-test.sock" },
      platform: "linux",
      createSocket: () => fake.socket,
      readinessTimeoutMs: 100,
    });
    try {
      expect(await readiness.attach()).toEqual({ ok: true });
      const waiting = readiness.wait();
      fake.emit({
        name: "pane.agent_status_changed",
        rawName: "pane.agent_status_changed",
        data: { pane_id: "w9:p1", agent_status: "idle" },
      });
      releaseFirst({ ok: true, result: { agent: { agent_status: "unknown" } } });
      expect(await waiting).toEqual({ status: "ready" });
      expect(probeCount).toBe(2);
      expect(fake.subscribedSpecs()).toEqual([
        { type: "pane.updated" },
        { type: "pane.agent_status_changed", pane_id: "w9:p1" },
      ]);
    } finally {
      await readiness.close();
    }
  });

  test("fails with endpoint_unavailable when only a CLI endpoint is resolvable", async () => {
    let socketCreated = false;
    const readiness = createPromptReadiness("w9:p1", {
      env: {},
      platform: "win32",
      readLockFile: () => null,
      createSocket: () => {
        socketCreated = true;
        return makeFakeSocket().socket;
      },
    });

    const attached = await readiness.attach();
    expect(attached.ok).toBe(false);
    if (!attached.ok) expect(attached.code).toBe("endpoint_unavailable");
    expect(socketCreated).toBe(false);
    await readiness.close();
  });

  test("subscribes to pane.updated, ignores idle-only probes, coalesces events, and resolves on skipped+session", async () => {
    let releaseFirstProbe!: (reply: SocketReply) => void;
    let probeCount = 0;
    const fake = makeFakeSocket({
      subscribed: false,
      callImpl: async () => {
        probeCount += 1;
        if (probeCount === 1) {
          return new Promise<SocketReply>((resolve) => {
            releaseFirstProbe = resolve;
          });
        }
        return {
          ok: true,
          result: {
            agent: {
              agent_status: "idle",
              screen_detection_skipped: true,
              agent_session: { value: "session-42" },
            },
          },
        };
      },
    });

    const readiness = createPromptReadiness("w9:p1", {
      env: { HERDR_SOCKET_PATH: "herdr-ctl-test" },
      platform: "win32",
      createSocket: () => fake.socket,
      readinessTimeoutMs: PROMPT_READINESS_TIMEOUT_MS,
      attachPollMs: 5,
    });

    const attachPromise = readiness.attach();
    expect(fake.socket.status().subscribed).toBe(false);
    setTimeout(() => fake.setSubscribed(true), 10);
    const attached = await attachPromise;
    expect(attached).toEqual({ ok: true });
    expect(fake.isStarted()).toBe(true);
    expect(fake.subscribedSpecs()).toEqual([{ type: "pane.updated" }]);

    // Events for other panes are ignored.
    fake.emit({ name: "pane.updated", rawName: "pane.updated", data: { pane: { pane_id: "w9:pOther" } } });
    expect(fake.calls).toHaveLength(0);

    // Event arriving before wait() (during startAgent) is captured and serialized.
    fake.emit({ name: "pane.updated", rawName: "pane.updated", data: { pane: { pane_id: "w9:p1" } } });
    fake.emit({ name: "pane.updated", rawName: "pane.updated", data: { pane: { pane_id: "w9:p1" } } });
    fake.emit({ name: "pane.updated", rawName: "pane.updated", data: { pane: { pane_id: "w9:p1" } } });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).toEqual({ method: "agent.get", params: { target: "w9:p1" } });

    const waitPromise = readiness.wait();
    // First probe returns idle-only: must not resolve yet, and coalesced pending triggers probe #2.
    releaseFirstProbe({
      ok: true,
      result: { agent: { agent_status: "idle", interactive_ready: true } },
    });

    const result = await waitPromise;
    expect(result).toEqual({ status: "ready" });
    expect(fake.calls).toHaveLength(2);

    // close() is idempotent and unsubscribes + closes socket once.
    await readiness.close();
    await readiness.close();
    expect(fake.handlerCount()).toBe(0);
    expect(fake.closedCount()).toBe(1);
  });

  test("aborting wait returns aborted and close drains an in-flight probe", async () => {
    let releaseProbe!: (reply: SocketReply) => void;
    let probeSettled = false;
    const fake = makeFakeSocket({
      callImpl: () =>
        new Promise<SocketReply>((resolve) => {
          releaseProbe = (reply) => {
            probeSettled = true;
            resolve(reply);
          };
        }),
    });
    const readiness = createPromptReadiness("w9:p1", {
      env: { HERDR_SOCKET_PATH: "herdr-ctl-test" },
      platform: "win32",
      createSocket: () => fake.socket,
    });

    expect(await readiness.attach()).toEqual({ ok: true });
    const ac = new AbortController();
    const waiting = readiness.wait(ac.signal);
    expect(fake.calls).toHaveLength(1);

    ac.abort();
    expect(await waiting).toEqual({ status: "aborted" });

    let closeDone = false;
    const closing = readiness.close().then(() => {
      closeDone = true;
    });
    await Promise.resolve();
    expect(closeDone).toBe(false);
    expect(fake.closedCount()).toBe(1);

    releaseProbe({ ok: false, code: "closed" });
    await closing;
    expect(probeSettled).toBe(true);
    expect(closeDone).toBe(true);
  });

  test("attach timeout cleans up partial subscription setup", async () => {
    const fake = makeFakeSocket({ subscribed: false });
    const readiness = createPromptReadiness("w9:p1", {
      env: { HERDR_SOCKET_PATH: "herdr-ctl-test" },
      platform: "win32",
      createSocket: () => fake.socket,
      attachTimeoutMs: 25,
      attachPollMs: 5,
    });

    const attached = await readiness.attach();
    expect(attached.ok).toBe(false);
    if (!attached.ok) expect(attached.code).toBe("attach_timeout");
    expect(fake.handlerCount()).toBe(0);
    expect(fake.closedCount()).toBe(1);
  });

  test("attach catches throwing readLockFile and returns structured AttachResult", async () => {
    const readiness = createPromptReadiness("w9:p1", {
      env: { APPDATA: "C:\\Users\\test\\AppData\\Roaming" },
      platform: "win32",
      readLockFile: () => {
        throw new Error("EACCES lock file");
      },
    });

    const attached = await readiness.attach();
    expect(attached.ok).toBe(false);
    if (!attached.ok) {
      expect(attached.code).toBe("attach_failed");
      expect(attached.error).toContain("EACCES lock file");
    }
    await readiness.close();
  });

  test("real short readiness deadline resolves to timeout when pane never becomes ready", async () => {
    const fake = makeFakeSocket({
      callImpl: async () => ({
        ok: true,
        result: { agent: { agent_status: "idle", interactive_ready: true } },
      }),
    });
    const readiness = createPromptReadiness("w9:p1", {
      env: { HERDR_SOCKET_PATH: "herdr-ctl-test" },
      platform: "win32",
      createSocket: () => fake.socket,
      readinessTimeoutMs: 30,
    });

    expect(await readiness.attach()).toEqual({ ok: true });
    const result = await readiness.wait();
    expect(result).toEqual({ status: "timeout" });
    expect(fake.calls.length).toBeGreaterThanOrEqual(1);
    await readiness.close();
  });

  test("rejected probe does not cause an unhandled rejection and subsequent ready probe still resolves", async () => {
    let probeCount = 0;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const fake = makeFakeSocket({
        callImpl: async () => {
          probeCount += 1;
          if (probeCount === 1) throw new Error("probe exploded");
          return {
            ok: true,
            result: {
              agent: {
                agent_status: "idle",
                screen_detection_skipped: true,
                agent_session: { value: "sess-ok" },
              },
            },
          };
        },
      });
      const readiness = createPromptReadiness("w9:p1", {
        env: { HERDR_SOCKET_PATH: "herdr-ctl-test" },
        platform: "win32",
        createSocket: () => fake.socket,
        readinessTimeoutMs: 500,
      });

      expect(await readiness.attach()).toEqual({ ok: true });
      const waiting = readiness.wait();
      await new Promise((r) => setTimeout(r, 15));
      fake.emit({ name: "pane.updated", rawName: "pane.updated", data: { pane: { pane_id: "w9:p1" } } });
      expect(await waiting).toEqual({ status: "ready" });
      expect(unhandled).toEqual([]);
      await readiness.close();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("synchronous probe throw does not latch a resolved promise", async () => {
    const fake = makeFakeSocket();
    const call = fake.socket.call.bind(fake.socket);
    let probeCount = 0;
    fake.socket.call = (method, params) => {
      probeCount += 1;
      if (probeCount === 1) throw new Error("sync probe exploded");
      return call(method, params);
    };
    const readiness = createPromptReadiness("w9:p1", {
      env: { HERDR_SOCKET_PATH: "herdr-ctl-test" },
      platform: "linux",
      createSocket: () => fake.socket,
      readinessTimeoutMs: 500,
    });

    try {
      expect(await readiness.attach()).toEqual({ ok: true });
      const waiting = readiness.wait();
      await new Promise((r) => setTimeout(r, 15));
      fake.emit({ name: "pane.updated", rawName: "pane.updated", data: { pane: { pane_id: "w9:p1" } } });
      expect(await waiting).toEqual({ status: "ready" });
      expect(probeCount).toBe(2);
    } finally {
      await readiness.close();
    }
  });

  test("direct close() during pending wait() resolves wait as aborted promptly", async () => {
    const fake = makeFakeSocket({
      callImpl: async () => ({
        ok: true,
        result: { agent: { agent_status: "idle", interactive_ready: true } },
      }),
    });
    const readiness = createPromptReadiness("w9:p1", {
      env: { HERDR_SOCKET_PATH: "herdr-ctl-test" },
      platform: "win32",
      createSocket: () => fake.socket,
      readinessTimeoutMs: 5_000,
    });

    expect(await readiness.attach()).toEqual({ ok: true });
    const waiting = readiness.wait();
    await readiness.close();

    const settled = await Promise.race([
      waiting,
      new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 50)),
    ]);
    expect(settled).toEqual({ status: "aborted" });
  });

  test("never-settling agent.get probe does not hang close() or pending wait()", async () => {
    const fake = makeFakeSocket({
      callImpl: () => new Promise<SocketReply>(() => {}),
    });
    const readiness = createPromptReadiness("w9:p1", {
      env: { HERDR_SOCKET_PATH: "herdr-ctl-test" },
      platform: "win32",
      createSocket: () => fake.socket,
      readinessTimeoutMs: 5_000,
    });

    expect(await readiness.attach()).toEqual({ ok: true });
    const waiting = readiness.wait();
    expect(fake.calls).toHaveLength(1);

    const closing = readiness.close();
    const [closeOutcome, waitOutcome] = await Promise.all([
      Promise.race([
        closing.then(() => "closed" as const),
        new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 1_000)),
      ]),
      Promise.race([
        waiting,
        new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 1_000)),
      ]),
    ]);

    expect(closeOutcome).toBe("closed");
    expect(waitOutcome).toEqual({ status: "aborted" });
    expect(fake.handlerCount()).toBe(0);
    expect(fake.closedCount()).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// launchAttempt — approve-flag wiring (the record fields at the call site)
// ---------------------------------------------------------------------------

describe("launchAttempt approve-flag wiring", () => {
  // The trust-store lookup inside launchAttempt resolves against agentDir(),
  // so PI_CODING_AGENT_DIR is repointed at a temp dir for the suite's duration
  // (restored in afterAll, mirroring wake.test.ts): the real
  // ~/.pi/agent/trust.json is never read or written.
  const originalAgentDir = process.env[ENV_AGENT_DIR];
  const suiteAgentDir = mkdtempSync(join(tmpdir(), "sub-herdr-approve-wiring-"));

  beforeAll(() => {
    process.env[ENV_AGENT_DIR] = suiteAgentDir;
  });

  afterAll(() => {
    if (originalAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
    else process.env[ENV_AGENT_DIR] = originalAgentDir;
    rmSync(suiteAgentDir, { recursive: true, force: true });
  });

  // The fixtures must be REAL dirs: hasTrustRequiringProjectResources stats the
  // tree, and childApproveFlag compares realpath identity.
  const P = mkdtempSync(join(tmpdir(), "sub-herdr-approve-p-"));
  const Q = mkdtempSync(join(tmpdir(), "sub-herdr-approve-q-"));
  // Q/.pi/settings.json makes Q trust-requiring.
  mkdirSync(join(Q, ".pi"), { recursive: true });
  writeFileSync(join(Q, ".pi", "settings.json"), "{}");

  const rec = (over: Partial<Parameters<typeof launchAttempt>[1]>) =>
    ({ ...stubRec, ...over } as Parameters<typeof launchAttempt>[1]);

  test("trusted, same .pi: the child's argv carries --approve", async () => {
    const r = recordingLauncher();
    const out = await launchAttempt(stubAgent, rec({ cwd: P, projectDir: join(P, ".pi"), projectTrusted: true }), "/tmp", "/tmp/p.md", r.launcher, stubChain);
    expect(out.ok).toBe(true);
    const argv = r.argv()!;
    expect(argv).toContain("--approve");
    expect(argv).not.toContain("--no-approve");
  });

  test("trusted, foreign trust-requiring cwd: the child's argv carries --no-approve", async () => {
    const r = recordingLauncher();
    const out = await launchAttempt(stubAgent, rec({ cwd: Q, projectDir: join(P, ".pi"), projectTrusted: true }), "/tmp", "/tmp/p.md", r.launcher, stubChain);
    expect(out.ok).toBe(true);
    const argv = r.argv()!;
    expect(argv).toContain("--no-approve");
    // A standalone --approve would silently trust a model-chosen cwd.
    expect(argv).not.toContain("--approve");
  });

  test("untrusted, same .pi: the child's argv carries --no-approve", async () => {
    const r = recordingLauncher();
    const out = await launchAttempt(stubAgent, rec({ cwd: P, projectDir: join(P, ".pi"), projectTrusted: false }), "/tmp", "/tmp/p.md", r.launcher, stubChain);
    expect(out.ok).toBe(true);
    const argv = r.argv()!;
    expect(argv).toContain("--no-approve");
    expect(argv).not.toContain("--approve");
  });

  test("a saved 'do not trust' decision is honored silently: neither flag crosses", async () => {
    // The suite's premise is "no saved decision"; a decision in the child's
    // store changes the verdict, so write one, check, and delete it in a
    // finally — the key is realpath'd, as the store normalizes it.
    new ProjectTrustStore(suiteAgentDir).set(realpathSync(Q), false);
    try {
      const r = recordingLauncher();
      const out = await launchAttempt(stubAgent, rec({ cwd: Q, projectDir: join(P, ".pi"), projectTrusted: true }), "/tmp", "/tmp/p.md", r.launcher, stubChain);
      expect(out.ok).toBe(true);
      const argv = r.argv()!;
      expect(argv).not.toContain("--approve");
      expect(argv).not.toContain("--no-approve");
    } finally {
      rmSync(join(suiteAgentDir, "trust.json"), { force: true });
    }
  });

  test("a saved 'trust' decision is honored silently too: no flag crosses to a foreign cwd", async () => {
    new ProjectTrustStore(suiteAgentDir).set(realpathSync(Q), true);
    try {
      const r = recordingLauncher();
      const out = await launchAttempt(stubAgent, rec({ cwd: Q, projectDir: join(P, ".pi"), projectTrusted: true }), "/tmp", "/tmp/p.md", r.launcher, stubChain);
      expect(out.ok).toBe(true);
      const argv = r.argv()!;
      expect(argv).not.toContain("--approve");
      expect(argv).not.toContain("--no-approve");
    } finally {
      rmSync(join(suiteAgentDir, "trust.json"), { force: true });
    }
  });

  test("the session_start notice handler fires for startup, not for reload", async () => {
    // The factory registers the handler on the pi API; a capture stub hands it
    // back so the test can dispatch the event directly. The stub is complete for
    // registration: the factory only calls pi.on and pi.registerTool at top level.
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    const savedHerdrEnv = process.env.HERDR_ENV;
    delete process.env.HERDR_ENV;
    try {
      factory({
        on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
          handlers.set(event, handler);
        },
        registerTool: () => undefined,
      } as unknown as Parameters<typeof factory>[0]);
    } finally {
      if (savedHerdrEnv === undefined) delete process.env.HERDR_ENV;
      else process.env.HERDR_ENV = savedHerdrEnv;
    }

    // A fleet child (PI_SUBAGENT_RUN_ID set) skips the notice: clear it for the
    // dispatch and restore it afterwards.
    const runId = process.env.PI_SUBAGENT_RUN_ID;
    delete process.env.PI_SUBAGENT_RUN_ID;
    try {
      const dir = mkdtempSync(join(tmpdir(), "sub-herdr-session-start-"));
      mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
      writeFileSync(join(dir, ".pi", "agents", "x.md"), "---\nname: x\n---\n");
      const notified: string[] = [];
      const ctx = {
        cwd: dir,
        isProjectTrusted: () => false,
        hasUI: true,
        ui: { notify: (msg: string) => notified.push(msg) },
      };
      await handlers.get("session_start")!({ reason: "startup" }, ctx);
      expect(notified).toHaveLength(1);
      expect(notified[0]).toContain(".pi/agents/");
      notified.length = 0;
      await handlers.get("session_start")!({ reason: "reload" }, ctx);
      expect(notified).toHaveLength(0);
    } finally {
      if (runId === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
      else process.env.PI_SUBAGENT_RUN_ID = runId;
    }
  });

  test("the session_start notice handler fires for reason 'new', and a fleet child skips it", async () => {
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    const savedHerdrEnv = process.env.HERDR_ENV;
    delete process.env.HERDR_ENV;
    try {
      factory({
        on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
          handlers.set(event, handler);
        },
        registerTool: () => undefined,
      } as unknown as Parameters<typeof factory>[0]);
    } finally {
      if (savedHerdrEnv === undefined) delete process.env.HERDR_ENV;
      else process.env.HERDR_ENV = savedHerdrEnv;
    }

    const runId = process.env.PI_SUBAGENT_RUN_ID;
    delete process.env.PI_SUBAGENT_RUN_ID;
    try {
      const dir = mkdtempSync(join(tmpdir(), "sub-herdr-session-start-new-"));
      mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
      writeFileSync(join(dir, ".pi", "agents", "x.md"), "---\nname: x\n---\n");
      const notified: string[] = [];
      const ctx = {
        cwd: dir,
        isProjectTrusted: () => false,
        hasUI: true,
        ui: { notify: (msg: string) => notified.push(msg) },
      };
      // reason "new": pi re-decided trust, so the notice fires again.
      await handlers.get("session_start")!({ reason: "new" }, ctx);
      expect(notified).toHaveLength(1);
      expect(notified[0]).toContain(".pi/agents/");
      // A fleet child (PI_SUBAGENT_RUN_ID set) skips it: the parent already
      // saw the notice for the same admission cwd.
      process.env.PI_SUBAGENT_RUN_ID = "sub-1234";
      notified.length = 0;
      await handlers.get("session_start")!({ reason: "new" }, ctx);
      expect(notified).toHaveLength(0);
    } finally {
      if (runId === undefined) delete process.env.PI_SUBAGENT_RUN_ID;
      else process.env.PI_SUBAGENT_RUN_ID = runId;
    }
  });
});

// ---------------------------------------------------------------------------
// classifyExecFailure — recovering a code from a non-zero exit
// ---------------------------------------------------------------------------

describe("classifyExecFailure", () => {
  // THE regression, at the seam where it actually lived: the bug was not a bad
  // parse, it was not *looking* on stderr. herdr prints refusals there with a
  // non-zero exit, and reporting "herdr exited 1" instead of the code is what
  // let agent_name_taken masquerade as a launch timeout across five runs.
  test("recovers the code from a refusal printed on stderr", () => {
    const r = classifyExecFailure({
      code: 1,
      stdout: "",
      stderr: JSON.stringify({ id: "cli:agent:start", error: { code: "agent_name_taken" } }),
    });
    expect(r.error).toBe("agent_name_taken");
    expect(r.ok).toBe(false);
  });

  test("still recovers a code from stdout, should herdr ever put it there", () => {
    const r = classifyExecFailure({
      code: 1,
      stdout: JSON.stringify({ error: { code: "invalid_agent_name" } }),
      stderr: "",
    });
    expect(r.error).toBe("invalid_agent_name");
  });

  test("exposes the parsed document so callers can read its detail", () => {
    const r = classifyExecFailure({
      code: 1,
      stderr: JSON.stringify({ id: "cli:agent:start", error: { code: "agent_name_taken" } }),
    });
    expect(r.data).not.toBeNull();
  });

  // A crash must NOT be dressed up as a structured refusal: those are reported
  // verbatim so a real problem stays visible.
  test("reports a genuine crash by its exit status, not a fake code", () => {
    expect(classifyExecFailure({ code: 137, stderr: "Killed" }).error).toBe("herdr exited 137");
    expect(classifyExecFailure({ code: "ENOENT", message: "spawn failed" }).error).toBe("herdr exited ENOENT");
    expect(classifyExecFailure({ message: "socket hang up" }).error).toBe("socket hang up");
  });

  test("always preserves raw stderr for diagnosis", () => {
    expect(classifyExecFailure({ code: 1, stderr: "boom" }).stderr).toBe("boom");
    expect(classifyExecFailure({ code: 1 }).stderr).toBe("");
  });

  test("preserves raw stdout alongside stderr and the recovered code", () => {
    const r = classifyExecFailure({
      code: 1,
      stdout: "PS C:\\repo>\n",
      stderr: JSON.stringify({ id: "cli:agent:start", error: { code: "agent_name_taken" } }),
    });
    expect(r.stdout).toBe("PS C:\\repo>\n");
    expect(r.error).toBe("agent_name_taken");
  });

  test("preserves raw stdout on a genuine crash too", () => {
    expect(classifyExecFailure({ code: 137, stdout: "partial output\n", stderr: "Killed" }).stdout).toBe("partial output\n");
    expect(classifyExecFailure({ code: 1 }).stdout).toBe("");
  });

  test("marks every failure as exitOk: false, so pane.read can tell a rejected process from exit-0 terminal text", () => {
    expect(classifyExecFailure({ code: 1, stderr: JSON.stringify({ error: { code: "pane_not_found" } }) }).exitOk).toBe(false);
    expect(classifyExecFailure({ code: 137, stderr: "Killed" }).exitOk).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// probeFromCall — only `agent_not_found` proves a pane is gone
// ---------------------------------------------------------------------------

describe("probeFromCall", () => {
  const failed = (error: string | null, data: Record<string, unknown> | null = null): HerdrCall => ({
    ok: false,
    data,
    error,
    stderr: "",
    stdout: "",
  });
  const reply = (agent: unknown): HerdrCall => ({ ok: true, data: { id: "cli:agent:get", result: { agent } }, error: null, stderr: "", stdout: "" });

  // Measured, herdr 0.9.1: the exact refusal for a missing pane.
  test("agent_not_found is the one proof of absence", () => {
    const call = classifyExecFailure({
      code: 1,
      stderr: JSON.stringify({ error: { code: "agent_not_found", message: "agent target w99:p99 not found" }, id: "cli:agent:get" }),
    });
    expect(probeFromCall(call)).toEqual({ kind: "gone" });
  });

  test("timeouts, crashes, ENOENT, malformed replies and other codes are unreachable, carrying the error", () => {
    expect(probeFromCall(failed("herdr exited 1"))).toEqual({ kind: "unreachable", error: "herdr exited 1" });
    expect(probeFromCall(classifyExecFailure({ code: "ENOENT", message: "spawn herdr ENOENT" }))).toEqual({
      kind: "unreachable",
      error: "herdr exited ENOENT",
    });
    expect(probeFromCall(classifyExecFailure({ message: "Command failed: timed out" }))).toEqual({
      kind: "unreachable",
      error: "Command failed: timed out",
    });
    expect(probeFromCall(failed("server_unavailable", { error: { code: "server_unavailable" } }))).toEqual({
      kind: "unreachable",
      error: "server_unavailable",
    });
    // Successful exit, but no usable document.
    expect(probeFromCall({ ok: true, data: null, error: null, stderr: "", stdout: "" }).kind).toBe("unreachable");
    expect(probeFromCall({ ok: true, data: { result: {} }, error: null, stderr: "", stdout: "" }).kind).toBe("unreachable");
    expect(probeFromCall({ ok: true, data: { result: "x" }, error: null, stderr: "", stdout: "" }).kind).toBe("unreachable");
    expect(probeFromCall(reply(null)).kind).toBe("unreachable");
  });

  test("a live reply preserves its status and optional name", () => {
    for (const status of ["idle", "working", "blocked", "done"] as const) {
      expect(probeFromCall(reply({ agent_status: status, name: "worker-sub-ab12" }))).toEqual({
        kind: "state",
        status,
        name: "worker-sub-ab12",
      });
    }
    expect(probeFromCall(reply({ agent_status: "working" }))).toEqual({ kind: "state", status: "working", name: undefined });
  });

  test("an unrecognised status on a successful reply normalises to unknown", () => {
    expect(probeFromCall(reply({ agent_status: "hibernating" }))).toEqual({ kind: "state", status: "unknown", name: undefined });
    expect(probeFromCall(reply({}))).toEqual({ kind: "state", status: "unknown", name: undefined });
  });
});

// ---------------------------------------------------------------------------
// Skill catalogue for subagents
//
// A subagent's system prompt is its definition body VERBATIM — pi builds
// `## Available Skills` for the orchestrator only, so without this an agent
// cannot know a skill exists. The catalogue is opt-in per agent.
// ---------------------------------------------------------------------------

/** Writes `<dir>/<name>/SKILL.md` with the given frontmatter body. */
function writeSkill(root: string, name: string, frontmatter: string): void {
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, name, "SKILL.md"), `---\n${frontmatter}\n---\n\nbody\n`);
}

describe("discoverSkills", () => {
  test("reads name and description, and unwraps a quoted description", async () => {
    const root = mkdtempSync(join(tmpdir(), "sub-herdr-skills-"));
    writeSkill(root, "firecrawl", 'name: firecrawl\ndescription: "Scrape the web, politely."');

    const found = await discoverSkills(root);
    expect(found).toHaveLength(1);
    expect(found[0].dir).toBe("firecrawl");
    expect(found[0].name).toBe("firecrawl");
    // The quotes are the YAML's, not part of the description.
    expect(found[0].description).toBe("Scrape the web, politely.");
    expect(found[0].path).toBe(join(root, "firecrawl", "SKILL.md"));
  });

  test("folds a block-scalar description onto one line", async () => {
    const root = mkdtempSync(join(tmpdir(), "sub-herdr-skills-"));
    writeSkill(root, "multi", "name: multi\ndescription: |\n  First line.\n  Second line.");

    const found = await discoverSkills(root);
    // The catalogue renders one line per skill, so a folded value must collapse
    // rather than inject newlines into the middle of the section.
    expect(found[0].description).toBe("First line. Second line.");
  });

  test("falls back to the directory name when frontmatter omits one", async () => {
    const root = mkdtempSync(join(tmpdir(), "sub-herdr-skills-"));
    writeSkill(root, "unnamed", "description: no name key");
    const found = await discoverSkills(root);
    expect(found[0].name).toBe("unnamed");
  });

  test("one unreadable skill costs only itself", async () => {
    const root = mkdtempSync(join(tmpdir(), "sub-herdr-skills-"));
    writeSkill(root, "good", "name: good\ndescription: fine");
    mkdirSync(join(root, "no-skill-md"), { recursive: true }); // no SKILL.md
    writeFileSync(join(root, "stray.txt"), "not a skill");

    const found = await discoverSkills(root);
    expect(found.map((s) => s.dir)).toEqual(["good"]);
  });

  test("reads a CRLF-encoded SKILL.md", async () => {
    // Four SKILL.md files in this repo are CRLF. A \n-only frontmatter pattern
    // read them as having NO frontmatter, so they silently vanished from every
    // consumer — the agent asked for five skills and got two, with no error.
    const root = mkdtempSync(join(tmpdir(), "sub-herdr-skills-"));
    mkdirSync(join(root, "crlf"), { recursive: true });
    writeFileSync(
      join(root, "crlf", "SKILL.md"),
      '---\r\nname: crlf\r\ndescription: "Windows line endings"\r\n---\r\n\r\nbody\r\n',
    );

    const found = await discoverSkills(root);
    expect(found).toHaveLength(1);
    expect(found[0].name).toBe("crlf");
    expect(found[0].description).toBe("Windows line endings");
    // And no carriage return leaks into the rendered catalogue line.
    expect(found[0].description).not.toContain("\r");
  });

  test("a missing skills directory is empty, not a throw", async () => {
    // Discovery runs on the launch path: it must never cost a delegation.
    expect(await discoverSkills(join(tmpdir(), "definitely-not-here-xyz"))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// skillEntriesFromPi
// ---------------------------------------------------------------------------

/** One entry shaped like pi's `Skill`, as `systemPromptOptions.skills` carries it. */
function piSkill(dir: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: dir,
    description: `desc of ${dir}`,
    filePath: `/root/${dir}/SKILL.md`,
    baseDir: `/root/${dir}`,
    disableModelInvocation: false,
    ...over,
  };
}

describe("skillEntriesFromPi", () => {
  test("maps pi's resolved list into catalogue entries", () => {
    const got = skillEntriesFromPi([piSkill("firecrawl")]);
    expect(got).toEqual([
      {
        dir: "firecrawl",
        name: "firecrawl",
        description: "desc of firecrawl",
        path: "/root/firecrawl/SKILL.md",
      },
    ]);
  });

  test("keys on the DIRECTORY, not the frontmatter name", () => {
    // `selectSkills` matches `SkillEntry.dir`, and the two are free to drift. A
    // name-keyed version passes for every skill where they agree and breaks on
    // the first package where they do not.
    const got = skillEntriesFromPi([
      piSkill("test-driven-development", { name: "Test-Driven Development (TDD)" }),
    ]);
    expect(got[0].dir).toBe("test-driven-development");
    expect(got[0].name).toBe("Test-Driven Development (TDD)");
    expect(selectSkills(["test-driven-development"], got)).toHaveLength(1);
  });

  test("a package skill is selectable, which is the bug this fixes", () => {
    // Before this, a child's catalogue came from `agent/skills/` alone, so
    // `skills: test-driven-development` resolved to nothing and selectSkills
    // dropped it silently.
    const entries = skillEntriesFromPi([
      piSkill("tdd-local"),
      piSkill("test-driven-development", {
        filePath: "/home/u/.pi/agent/git/github.com/obra/superpowers/skills/test-driven-development/SKILL.md",
        baseDir: "/home/u/.pi/agent/git/github.com/obra/superpowers/skills/test-driven-development",
      }),
    ]);
    const sel = selectSkills(["test-driven-development"], entries);
    expect(sel).toHaveLength(1);
    expect(sel[0].path).toContain("superpowers");
  });

  test("keeps disable-model-invocation skills", () => {
    // pi filters those only when *rendering* the orchestrator's prompt. An agent
    // that explicitly declares one should still get it.
    const got = skillEntriesFromPi([piSkill("handoff", { disableModelInvocation: true })]);
    expect(got.map((s) => s.dir)).toEqual(["handoff"]);
  });

  test("falls back to the SKILL.md's parent when baseDir is absent", () => {
    const got = skillEntriesFromPi([piSkill("x", { baseDir: undefined })]);
    expect(got[0].dir).toBe("x");
  });

  test("falls back to the directory when the name is empty", () => {
    expect(skillEntriesFromPi([piSkill("y", { name: "" })])[0].name).toBe("y");
    expect(skillEntriesFromPi([piSkill("z", { description: 42 })])[0].description).toBe("");
  });

  test("skips malformed entries rather than throwing", () => {
    // This runs on the launch path: a bad entry must cost itself, never the spawn.
    const got = skillEntriesFromPi([
      null,
      undefined,
      "nonsense",
      42,
      {},
      { filePath: "" },
      piSkill("good"),
    ] as unknown[]);
    expect(got.map((s) => s.dir)).toEqual(["good"]);
  });

  test("an empty or absent list is empty, not a throw", () => {
    expect(skillEntriesFromPi([])).toEqual([]);
    expect(skillEntriesFromPi(undefined as unknown as unknown[])).toEqual([]);
  });

  test("dedups by directory, keeping the first", () => {
    const got = skillEntriesFromPi([
      piSkill("dup", { description: "first" }),
      piSkill("dup", { description: "second" }),
    ]);
    expect(got).toHaveLength(1);
    expect(got[0].description).toBe("first");
  });

  test("sorts by directory, so the catalogue order is stable", () => {
    const got = skillEntriesFromPi([piSkill("zebra"), piSkill("alpha"), piSkill("middle")]);
    expect(got.map((s) => s.dir)).toEqual(["alpha", "middle", "zebra"]);
  });
});

describe("selectSkills", () => {
  const available = [
    { dir: "a", name: "a", description: "A", path: "/s/a/SKILL.md" },
    { dir: "b", name: "b", description: "B", path: "/s/b/SKILL.md" },
    { dir: "c", name: "c", description: "C", path: "/s/c/SKILL.md" },
  ];

  test("no declaration selects nothing, which is the pre-feature behaviour", () => {
    expect(selectSkills(undefined, available)).toEqual([]);
    expect(selectSkills([], available)).toEqual([]);
  });

  test("the wildcard selects every skill", () => {
    expect(selectSkills([SKILLS_WILDCARD], available)).toHaveLength(3);
  });

  test("named skills come back in the order the agent declared them", () => {
    // Declaration order is the agent's priority order; alphabetising would bury
    // the skill it listed first.
    expect(selectSkills(["c", "a"], available).map((s) => s.dir)).toEqual(["c", "a"]);
  });

  test("an unknown name is dropped rather than failing the launch", () => {
    // A renamed or deleted skill must not break every delegation to an agent
    // whose frontmatter still mentions it.
    expect(selectSkills(["a", "ghost"], available).map((s) => s.dir)).toEqual(["a"]);
  });

  test("a duplicate declaration is listed once", () => {
    expect(selectSkills(["a", "a"], available).map((s) => s.dir)).toEqual(["a"]);
  });
});

describe("appendSkillCatalogue", () => {
  const skills = [{ dir: "firecrawl", name: "firecrawl", description: "Scrape", path: "/s/f/SKILL.md" }];

  test("an agent with no skills gets a byte-identical prompt", () => {
    // The whole feature has to be invisible to the seven agents that do not
    // opt in, or it is a silent rewrite of every existing subagent prompt.
    const body = "You are a worker.\n";
    expect(appendSkillCatalogue(body, [], true)).toBe(body);
  });

  test("the catalogue carries each skill's description and path", () => {
    const out = appendSkillCatalogue("Body.", skills, true);
    expect(out).toContain("## Available Skills");
    expect(out).toContain("**firecrawl**");
    expect(out).toContain("Scrape");
    expect(out).toContain("/s/f/SKILL.md");
    expect(out.startsWith("Body.")).toBe(true);
  });

  test("a reader-less agent is told to delegate instead of to read", () => {
    const withRead = appendSkillCatalogue("B.", skills, true);
    const without = appendSkillCatalogue("B.", skills, false);
    expect(withRead).toContain("Read a skill's file");
    expect(without).toContain("no file-reading tool");
    expect(without).toContain("delegate");
  });

  test("an empty description still renders a usable line", () => {
    const out = appendSkillCatalogue("B.", [{ dir: "x", name: "x", description: "", path: "/p" }], true);
    expect(out).toContain("(no description)");
  });

  test("tells the child a declared skill is the expected method, not a reference", () => {
    // Matches the orchestrator's stance (`dynamic-prompt.ts`). The earlier
    // wording — "read the file only when its description matches what you are
    // doing" — made an opt-in declaration sound optional, which is the one thing
    // it is not: somebody wrote that `skills:` key on purpose.
    const out = appendSkillCatalogue("B.", skills, true);
    expect(out).toContain("Check this list before you start");
    expect(out).toContain("rather than improvising");
    expect(out).not.toContain("only when its description matches");
  });
});

describe("parseAgentFile skills key", () => {
  test("reads inline and block spellings, and absent means undefined", () => {
    const mk = (fm: string) => parseAgentFile(`---\nname: a\n${fm}\n---\nbody`, "a.md");
    expect(mk("skills: firecrawl, tdd")?.skills).toEqual(["firecrawl", "tdd"]);
    expect(mk("skills:\n  - firecrawl\n  - tdd")?.skills).toEqual(["firecrawl", "tdd"]);
    expect(mk("skills: *")?.skills).toEqual(["*"]);
    // Absent must stay undefined, not [], so the spawn path's guard is honest.
    expect(mk("model: x")?.skills).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Delegation lineage: cycles and callable_by
//
// Nothing else bounds the delegation tree, and `lib/dotenv.ts` records a fork
// bomb in this repo's history. The bound is the agent's own ancestry, carried
// in an env var its PARENT stamped: no agent may appear twice in its lineage,
// so every generation must introduce a new agent and a finite roster ends the
// chain by itself. This replaced a numeric depth cap, which had to be tuned and
// was wrong once (a cap of 1 silently refused the orchestrator's own child).
// ---------------------------------------------------------------------------

describe("parseLineage / formatLineage", () => {
  test("an unset or empty value is the human's orchestrator", () => {
    expect(parseLineage(undefined)).toEqual([]);
    expect(parseLineage("")).toEqual([]);
  });

  test("round-trips a chain", () => {
    expect(parseLineage("worker,librarian")).toEqual(["worker", "librarian"]);
    expect(formatLineage(["worker", "librarian"])).toBe("worker,librarian");
  });

  test("tolerates padding and empty segments", () => {
    // A hand-edited or shell-mangled value must not invent a nameless ancestor,
    // which would make `lineage.at(-1)` an empty-string caller.
    expect(parseLineage(" worker , librarian ")).toEqual(["worker", "librarian"]);
    expect(parseLineage("worker,,librarian,")).toEqual(["worker", "librarian"]);
  });
});

describe("lineageRejection: cycles", () => {
  test("the orchestrator may spawn anything", () => {
    expect(lineageRejection("librarian", undefined, [])).toBeUndefined();
    expect(lineageRejection("worker", undefined, [])).toBeUndefined();
  });

  test("librarian -> librarian is refused", () => {
    // The case that motivated this design: a librarian spawning librarians is
    // the fork-bomb shape, and it is now impossible rather than discouraged.
    expect(lineageRejection("librarian", undefined, ["librarian"])).toBeDefined();
  });

  test("an agent anywhere in the ancestry is refused, not just the direct parent", () => {
    // worker -> librarian -> spiker -> librarian must fail at the last hop.
    expect(
      lineageRejection("librarian", undefined, ["worker", "librarian", "spiker"]),
    ).toBeDefined();
  });

  test("the refusal shows the chain and names the way out", () => {
    const msg = lineageRejection("librarian", undefined, ["worker", "librarian"]) ?? "";
    expect(msg).toContain("worker → librarian → librarian");
    expect(msg).toMatch(/your own tools|report what you need/);
  });

  test("the intended chains are allowed", () => {
    // worker -> librarian (ask a research question)
    expect(lineageRejection("librarian", ["worker"], ["worker"])).toBeUndefined();
    // librarian -> spiker (confirm external code really behaves as documented)
    expect(lineageRejection("spiker", ["librarian"], ["worker", "librarian"])).toBeUndefined();
    // librarian -> summarizer (condense a huge page)
    expect(lineageRejection("summarizer", ["librarian"], ["worker", "librarian"])).toBeUndefined();
  });
});

describe("lineageRejection: callable_by", () => {
  test("an agent with no callable_by is orchestrator-only, never implicitly public", () => {
    expect(lineageRejection("worker", undefined, ["advisor"])).toBeDefined();
    expect(lineageRejection("worker", [], ["advisor"])).toBeDefined();
    expect(lineageRejection("worker", undefined, [])).toBeUndefined();
    expect(lineageRejection("worker", undefined, ["advisor"])).toContain("orchestrator");
  });

  test("`any` is the explicit public declaration", () => {
    expect(lineageRejection("x", ["any"], ["advisor"])).toBeUndefined();
    expect(lineageRejection("x", ["any"], ["worker", "librarian"])).toBeUndefined();
    // `any` does not override the cycle rule.
    expect(lineageRejection("x", ["any"], ["x"])).toBeDefined();
  });

  test("`orchestrator` names the human's orchestrator, not a caller agents can claim", () => {
    expect(lineageRejection("x", ["orchestrator"], [])).toBeUndefined();
    expect(lineageRejection("x", ["orchestrator"], ["worker"])).toBeDefined();
  });

  test("a private helper refuses a caller not on its list", () => {
    expect(lineageRejection("summarizer", ["librarian"], ["worker"])).toBeDefined();
    expect(lineageRejection("summarizer", ["librarian"], ["reviewer", "spiker"])).toBeDefined();
  });

  test("a private helper accepts its declared caller", () => {
    expect(lineageRejection("summarizer", ["librarian"], ["librarian"])).toBeUndefined();
  });

  test("only the DIRECT caller counts, not a distant ancestor", () => {
    // A librarian high in the chain must not let an unrelated agent below it
    // borrow its private helper.
    expect(lineageRejection("summarizer", ["librarian"], ["librarian", "spiker"])).toBeDefined();
  });

  test("the human's orchestrator may spawn a private helper directly", () => {
    // Empty lineage is the human, which an agent cannot forge: the value is
    // written by the parent process. Being able to run a helper by hand is how
    // you debug one.
    expect(lineageRejection("summarizer", ["librarian"], [])).toBeUndefined();
  });

  test("the refusal names the permitted callers and the caller it saw", () => {
    const msg = lineageRejection("summarizer", ["librarian"], ["worker"]) ?? "";
    expect(msg).toContain("librarian");
    expect(msg).toContain("worker");
  });

  test("a cycle is reported ahead of callable_by", () => {
    // Both rules fire; the cycle is the more fundamental fact, and reporting
    // "you may not call yourself" is more useful than a permissions list.
    const msg = lineageRejection("librarian", ["librarian"], ["librarian"]) ?? "";
    expect(msg).toContain("ancestry");
  });
});

describe("normalizeChildCwd", () => {
  // Native absolute roots, not POSIX literals: on win32 a drive-relative
  // "/x" resolves against C:\, so base, home and every expected value are
  // derived with the same resolve()/join() the function itself uses.
  const base = resolve(tmpdir(), "herdr-cwd-work");
  const home = resolve(tmpdir(), "herdr-cwd");

  test('"." is the parent cwd itself', () => {
    expect(normalizeChildCwd(".", base, home)).toBe(resolve(base, "."));
  });

  test("a bare word is relative to the parent cwd, not the herdr server cwd", () => {
    expect(normalizeChildCwd("repo", base, home)).toBe(resolve(base, "repo"));
  });

  test('"../x" climbs out of the parent cwd', () => {
    expect(normalizeChildCwd("../x", base, home)).toBe(resolve(base, "../x"));
  });

  test('"~/x" and "~" expand to the home dir', () => {
    expect(normalizeChildCwd("~/x", base, home)).toBe(join(home, "x"));
    expect(normalizeChildCwd("~", base, home)).toBe(join(home, ""));
  });

  test("an absolute cwd passes through, resolved", () => {
    const other = resolve(tmpdir(), "herdr-cwd-else-where");
    expect(normalizeChildCwd(other, base, home)).toBe(resolve(other));
    expect(normalizeChildCwd(join(other, "."), base, home)).toBe(resolve(other));
  });
});

describe("resolveChildEnvironment", () => {
  test("an omitted request inherits a configured host", () => {
    expect(resolveChildEnvironment(undefined, "hornet", ["hornet", "eagle"])).toEqual({ env: "hornet" });
  });

  test("an omitted request inherits local when the parent is local", () => {
    expect(resolveChildEnvironment(undefined, LOCAL_ENV, ["hornet"])).toEqual({ env: LOCAL_ENV });
  });

  test("a phantom inherited value falls back to local, never to a phantom", () => {
    expect(resolveChildEnvironment(undefined, "ghost", ["hornet"])).toEqual({ env: LOCAL_ENV });
    expect(resolveChildEnvironment(undefined, "", ["hornet"])).toEqual({ env: LOCAL_ENV });
  });

  test("an explicit local overrides an inherited host", () => {
    expect(resolveChildEnvironment(LOCAL_ENV, "hornet", ["hornet"])).toEqual({ env: LOCAL_ENV });
  });

  test("an explicit configured host overrides the inherited value", () => {
    expect(resolveChildEnvironment("eagle", "hornet", ["hornet", "eagle"])).toEqual({ env: "eagle" });
    expect(resolveChildEnvironment("eagle", "ghost", ["hornet", "eagle"])).toEqual({ env: "eagle" });
  });

  test("an unknown explicit value errors naming the valid values", () => {
    expect(resolveChildEnvironment("ghost", "hornet", ["hornet", "eagle"])).toEqual({
      error: 'unknown environment "ghost" — valid: local, hornet, eagle',
    });
    expect(resolveChildEnvironment("ghost", LOCAL_ENV, [])).toEqual({
      error: 'unknown environment "ghost" — valid: local',
    });
  });
});

describe("admitSpawn", () => {
  const mk = (name: string, extra: Partial<AgentInfo> = {}): AgentInfo => ({
    name,
    description: `${name} agent`,
    promptBody: `Body for ${name}.`,
    filePath: `${name}.md`,
    model: "openai/gpt-5.6-sol",
    ...extra,
  });
  // An in-memory roster shaped like the fleet: worker → reviewer, a private
  // librarian helper, an orchestrator-only healthcheck, and a skill agent.
  const roster: AgentInfo[] = [
    // Sorted by name, as `delegationRoster(...).all` is.
    mk("healthcheck", { callableBy: ["orchestrator"], fallbackModels: ["qwen/qwen3.8-27b"] }),
    mk("modelless", { callableBy: ["any"], model: undefined }),
    mk("observer", { callableBy: ["any"], skill: "technical-analysis" }),
    mk("reviewer", { callableBy: ["worker"] }),
    mk("summarizer", { callableBy: ["librarian"] }),
    mk("worker", { callableBy: ["orchestrator"] }),
  ];
  const tool = { kind: "tool-delegation" } as const;
  const health = { kind: "system-health-check", targetRunId: "sub-1a2b" } as const;
  const req = (agent: string, origin: typeof tool | typeof health = tool, model?: string) => ({
    agent,
    task: "do the thing",
    cwd: "/work",
    ...(model !== undefined ? { model } : {}),
    origin,
  });

  test("an unknown agent lists exactly what this lineage may spawn", () => {
    expect(admitSpawn(req("nobody"), roster, ["worker"])).toEqual({
      ok: false,
      error:
        'Unknown agent "nobody". Available agents: modelless, observer (skill: technical-analysis), reviewer.',
    });
  });

  test("the unknown-agent list uses normal lineage rules even for a health check", () => {
    // healthcheck is orchestrator-only; a system origin must not advertise it.
    expect(admitSpawn(req("nobody", health), roster, ["worker"])).toEqual({
      ok: false,
      error:
        'Unknown agent "nobody". Available agents: modelless, observer (skill: technical-analysis), reviewer.',
    });
  });

  test("an unknown agent with nothing spawnable says none", () => {
    expect(admitSpawn(req("nobody"), [mk("worker")], ["worker"])).toEqual({
      ok: false,
      error: 'Unknown agent "nobody". Available agents: none.',
    });
  });

  test("the unknown-agent list marks a project-origin agent with (project)", () => {
    const rosterWithProject = [...roster, mk("proj-agent", { origin: "project", callableBy: ["any"] })];
    const out = admitSpawn(req("nobody"), rosterWithProject, ["worker"]) as { ok: boolean; error: string };
    expect(out.ok).toBe(false);
    expect(out.error).toContain("proj-agent (project)");
  });

  test("a cycle is refused", () => {
    expect(admitSpawn(req("reviewer"), roster, ["worker", "reviewer"])).toEqual({
      ok: false,
      error:
        '"reviewer" is already in this delegation\'s ancestry (worker → reviewer → reviewer), so spawning it ' +
        "again would be a cycle. Do this part with your own tools, or report what you " +
        "need so the agent above you can take it from here.",
    });
  });

  test("callable_by refuses a tool delegation from a caller it does not name", () => {
    expect(admitSpawn(req("summarizer"), roster, ["worker"])).toEqual({
      ok: false,
      error:
        '"summarizer" can only be spawned by: librarian. ' +
        'You are "worker", so this delegation was refused. Do this part with your own ' +
        "tools, or report what you need so the agent above you can delegate it.",
    });
  });

  test("an unusable explicit model is the caller's to fix", () => {
    expect(admitSpawn(req("reviewer", tool, "fallback/auto"), roster, ["worker"])).toEqual({
      ok: false,
      error:
        'Requested model "fallback/auto" is not usable. The accepted grammar is `provider/id` or `provider/id|level` (level: off|minimal|low|medium|high|xhigh|max); a pi-style `ref:level` is translated only when the ref is itself a plain `provider/id`, and `fallback/auto` is not accepted — the router cannot route to itself. Pass a valid model, or omit `model` to use the agent\'s declaration.',
    });
  });

  test("a declaration with no usable chain is the agent file's to fix", () => {
    expect(admitSpawn(req("modelless"), roster, [])).toEqual({
      ok: false,
      error:
        'Agent "modelless" declares no usable model: its model/fallback_models contains no reference the router can serve. Fix the agent definition — children launch on fallback/auto, which needs at least one entry.',
    });
  });

  test("a non-string cwd (a hostile meta.json) is refused before anything is spent", () => {
    const out = admitSpawn({ ...req("worker"), cwd: 42 as unknown as string }, roster, ["orchestrator"]);
    expect(out).toEqual({
      ok: false,
      error: "subagent: the run's working directory is not a usable path.",
    });
  });

  test("an empty-string cwd is refused too", () => {
    const out = admitSpawn({ ...req("worker"), cwd: "" }, roster, ["orchestrator"]);
    expect(out).toEqual({
      ok: false,
      error: "subagent: the run's working directory is not a usable path.",
    });
  });

  test("a tool delegation is admitted with its chain and no healthCheckOf", () => {
    const out = admitSpawn(req("reviewer"), roster, ["worker"]);
    expect(out).toEqual({
      ok: true,
      agent: roster.find((a) => a.name === "reviewer")!,
      chain: ["openai/gpt-5.6-sol"],
      task: "do the thing",
      cwd: "/work",
      environment: LOCAL_ENV,
    });
    expect("healthCheckOf" in out).toBe(false);
  });

  test("a health check bypasses callable_by", () => {
    // The same lineage is refused for a tool delegation of healthcheck.
    expect(admitSpawn(req("healthcheck"), roster, ["worker"]).ok).toBe(false);
    expect(admitSpawn(req("healthcheck", health), roster, ["worker"]).ok).toBe(true);
  });

  test("a health check is still refused for a cycle", () => {
    expect(admitSpawn(req("healthcheck", health), roster, ["healthcheck"])).toEqual({
      ok: false,
      error:
        '"healthcheck" is already in this delegation\'s ancestry (healthcheck → healthcheck), so spawning it ' +
        "again would be a cycle. Do this part with your own tools, or report what you " +
        "need so the agent above you can take it from here.",
    });
  });

  test("an admitted health check carries targetRunId as healthCheckOf", () => {
    expect(admitSpawn(req("healthcheck", health), roster, ["worker", "reviewer"])).toEqual({
      ok: true,
      agent: roster.find((a) => a.name === "healthcheck")!,
      chain: ["openai/gpt-5.6-sol", "qwen/qwen3.8-27b"],
      task: "do the thing",
      cwd: "/work",
      environment: LOCAL_ENV,
      healthCheckOf: "sub-1a2b",
    });
  });
  test("an omitted environment inherits a configured host", () => {
    const out = admitSpawn(req("reviewer"), roster, ["worker"], ["hornet", "eagle"], "hornet");
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.environment).toBe("hornet");
  });

  test("a phantom inherited environment falls back to local at admission", () => {
    const out = admitSpawn(req("reviewer"), roster, ["worker"], ["hornet"], "ghost");
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.environment).toBe(LOCAL_ENV);
  });

  test("an explicit local or host environment overrides the inherited value", () => {
    const local = admitSpawn({ ...req("reviewer"), environment: LOCAL_ENV }, roster, ["worker"], ["hornet", "eagle"], "hornet");
    expect(local.ok).toBe(true);
    if (local.ok) expect(local.environment).toBe(LOCAL_ENV);
    const host = admitSpawn({ ...req("reviewer"), environment: "eagle" }, roster, ["worker"], ["hornet", "eagle"], "hornet");
    expect(host.ok).toBe(true);
    if (host.ok) expect(host.environment).toBe("eagle");
  });

  test("an unknown explicit environment is refused before agent lookup, naming the valid values", () => {
    // The agent is unknown too: the environment refusal must win, because
    // admission validates the environment before it looks the agent up.
    expect(admitSpawn({ ...req("nobody"), environment: "ghost" }, roster, ["worker"], ["hornet", "eagle"], "hornet")).toEqual({
      ok: false,
      error: 'unknown environment "ghost" — valid: local, hornet, eagle',
    });
  });

  test("the cwd refusal still precedes the environment refusal", () => {
    expect(admitSpawn({ ...req("worker"), cwd: "", environment: "ghost" }, roster, ["orchestrator"], ["hornet"])).toEqual({
      ok: false,
      error: "subagent: the run's working directory is not a usable path.",
    });
  });

});

describe("the fleet delegation graph (agents/*.md callable_by)", () => {
  // The designed graph, written out once. Every edge here is backed by a
  // `subagent(agent: ...)` instruction in the caller's prompt body; an edge
  // that is not here is refused at spawn and absent from the caller's roster.
  // Known exception: `worker → reviewer, verifier` are an intentionally unused
  // capability (`agent/AGENTS.md`); everything else must stay body-backed.
  // Changing an agent's callers is a deliberate edit to BOTH this table and the
  // agent file.
  const EXPECTED: Record<string, string[]> = {
    explorer: ["orchestrator", "librarian"],
    healthcheck: ["orchestrator"],
    librarian: ["orchestrator", "advisor", "reviewer", "spiker", "verifier", "worker"],
    advisor: ["orchestrator", "planner"],
    planner: ["orchestrator"],
    reviewer: ["orchestrator", "worker"],
    spiker: ["orchestrator", "librarian"],
    summarizer: ["librarian"],
    verifier: ["orchestrator", "worker"],
    worker: ["orchestrator"],
  };

  test("a system spawn (health check) skips callable_by but not the cycle rule", () => {
    expect(lineageRejection("healthcheck", ["orchestrator"], ["worker"])).toBeDefined();
    expect(
      lineageRejection("healthcheck", ["orchestrator"], ["worker"], { system: true }),
    ).toBeUndefined();
    expect(
      lineageRejection("healthcheck", ["orchestrator"], ["healthcheck"], { system: true }),
    ).toBeDefined();
  });

  test("every skill-shipped agent declares callable_by too", async () => {
    const skillAgents = await discoverSkillAgents(skillsDir());
    expect(skillAgents.length).toBeGreaterThan(0);
    for (const a of skillAgents) expect(a.callableBy?.length ?? 0).toBeGreaterThan(0);
  });

  test("every agent file declares callable_by, matching the designed graph", async () => {
    const agents = await discoverAgents(agentsDir());
    const actual = Object.fromEntries(agents.map((a) => [a.name, a.callableBy]));
    expect(actual).toEqual(EXPECTED);
  });

  test("planner can delegate to advisor and both instruction edges are body-backed", async () => {
    const agents = await discoverAgents(agentsDir());
    const roster = (lineage: string[]) => spawnableAgents(agents, lineage).map((a) => a.name).sort();
    const planner = agents.find((a) => a.name === "planner")!;
    const advisor = agents.find((a) => a.name === "advisor")!;
    expect(planner.tools).toEqual(expect.arrayContaining(["subagent", "subagent_tasks"]));
    expect(advisor.callableBy).toEqual(["orchestrator", "planner"]);
    expect((planner as { promptBody?: string }).promptBody ?? "").toContain('subagent(agent: "advisor"');
    expect((planner as { promptBody?: string }).promptBody ?? "").toContain('subagent_report(..., to: "orchestrator", wait: true)');
    expect((planner as { promptBody?: string }).promptBody ?? "").toContain("multiple systems");
    expect((advisor as { promptBody?: string }).promptBody ?? "").toContain('subagent_report(..., to: "orchestrator")');
    expect((advisor as { promptBody?: string }).promptBody ?? "").toContain("wait: true");
    expect((advisor as { promptBody?: string }).promptBody ?? "").toContain("planner message");
    expect(roster(["planner"])).toEqual(["advisor"]);
  });

  // The fleet is the user's agent dir, and a container with HOME=/tmp has none of it. A silent
  // `return` inside the body prints a pass for an assertion that ran nothing, so the skip is
  // declared where the report can show it.
  const fleetOnDisk = (() => {
    try {
      return readdirSync(agentsDir()).some((f) => f.endsWith(".md"));
    } catch {
      return false;
    }
  })();

  test.skipIf(!fleetOnDisk)("no agent declares a self-grading pass — the orchestrator's single pass is the only grade", async () => {
    // `dynamic-prompt.ts` tells the orchestrator that no child's diff arrives graded and that
    // it grades each deliverable once. Agent bodies are prose a human edits, so that premise
    // is pinned: an agent that starts self-grading turns the orchestrator's pass back into a
    // duplicate. The worker → reviewer/verifier edges in EXPECTED stay as an unused capability;
    // enforcing the rule as data means removing them from callable_by, which refuses the spawn
    // through `lineageRejection`.
    // Fence-stripped: a code fence may quote a heading or instruction (e.g. a
    // report template) without it being that agent's contract. A loose predicate
    // would certify any agent whose body merely shows such a heading, so the gate
    // it protects ("no agent self-grades") would rest on a match that means nothing.
    const selfGrades = (body: string) => {
      const prose = body.replace(/```[\s\S]*?```/g, "");
      return (
        /^#{1,6}\s*quality pass/im.test(prose) ||
        /^#{1,6}\s*(grade|review)\b.*\b(your|own)\b/im.test(prose) ||
        /run(s|ing)?( the| a)? (quality|grading|code-review) pass\b/i.test(prose) ||
        /grade your own/i.test(prose)
      );
    };
    // Positive controls: each disjunct must be able to fire, or the `toEqual([])`
    // below proves nothing. The renamed-heading arm (`## Grade your diff`) is the
    // gap the spawn-call check alone would leave open.
    expect(selfGrades("## Quality Pass\nhand your diff to the reviewer")).toBe(true);
    expect(selfGrades("## Grade your diff\nDelegate the pass to the reviewer.")).toBe(true);
    expect(selfGrades("run the quality pass before reporting")).toBe(true);
    expect(selfGrades("run a grading pass before reporting")).toBe(true);
    expect(selfGrades("run the code-review pass before reporting")).toBe(true);
    expect(selfGrades("grade your own work before reporting")).toBe(true);
    // Negative controls: grading-shaped words without the grading context must not
    // fire, or an unrelated edit to some other agent's prose turns this gate red
    // with a self-grading message.
    expect(selfGrades("run the password manager once")).toBe(false);
    expect(selfGrades("run a passenger check")).toBe(false);
    expect(selfGrades("running passes")).toBe(false);
    const fleet = await discoverAgents(agentsDir());
    // Guarded by `test.skipIf` above: with no fleet on disk there is no body to read.
    const all = [...fleet, ...(await discoverSkillAgents(skillsDir()))];
    const graded = all.filter((a) => selfGrades((a as { promptBody?: string }).promptBody ?? "")).map((a) => a.name);
    expect(graded).toEqual([]);

    // Fence-blind structural check: no agent body — fleet or skill-shipped — may
    // instruct a reviewer/verifier spawn, in any spacing, quote style, or call
    // shape, inside fences or not. The role alternation stays: a body may
    // instruct other spawns (worker's research section does), and those are
    // legitimate.
    const spawnCall = /\bsubagent\s*\(\s*[{[]?\s*agent\s*:\s*["'`](reviewer|verifier)["'`]/;
    // Positive controls: the pin must fire on every variant a reintroduced spawn
    // instruction can take — not just the canonical form the first version of
    // this test was written against.
    expect(spawnCall.test('subagent(agent: "reviewer", task: "x")')).toBe(true);
    expect(spawnCall.test('subagent (agent: "verifier", task: "y")')).toBe(true);
    expect(spawnCall.test('subagent(agent : "reviewer", task: "z")')).toBe(true);
    expect(spawnCall.test("subagent(agent: `verifier`, task: \"w\")")).toBe(true);
    expect(spawnCall.test('subagent({agent: "reviewer", task: "v"})')).toBe(true);
    // A spawn of a non-grader is legitimate and must not trip the pin.
    expect(spawnCall.test('subagent(agent: "librarian", task: "q")')).toBe(false);
    const graderCallers = new Set(
      all
        .filter((a) => a.name === "reviewer" || a.name === "verifier")
        .flatMap((a) => a.callableBy ?? [])
        .filter((c) => c !== "orchestrator" && c !== "any"),
    );
    // Capability control: the loop below is blanket, so this is what proves the
    // worker → reviewer/verifier edge still exists in the data — without it a
    // silent `callable_by` drop would make the blanket check pass vacuously.
    expect(graderCallers.has("worker")).toBe(true);
    for (const a of all) {
      expect({ agent: a.name, spawnsGrader: spawnCall.test((a as { promptBody?: string }).promptBody ?? "") }).toEqual({
        agent: a.name,
        spawnsGrader: false,
      });
    }

    const worker = all.find((a) => a.name === "worker") as { promptBody?: string; description?: string } | undefined;
    expect(worker?.promptBody ?? "").toContain("graded: none");
    expect(worker?.promptBody ?? "").not.toContain('subagent(agent: "reviewer"');
    expect(worker?.promptBody ?? "").not.toContain('subagent(agent: "verifier"');
    // The description is the routing signal in the orchestrator's agents table; it must
    // not name a section ("the quality pass") that only exists in grader-equipped installs.
    expect(worker?.description ?? "").toContain("the orchestrator grades it");
    expect(worker?.description ?? "").not.toContain("quality pass");
  });

  test("every named caller is a real agent, `orchestrator`, or `any`", async () => {
    const agents = await discoverAgents(agentsDir());
    const names = new Set([...agents.map((a) => a.name), "orchestrator", "any"]);
    for (const a of [...agents, ...(await discoverSkillAgents(skillsDir()))]) for (const c of a.callableBy ?? []) expect(names.has(c)).toBe(true);
  });

  test("a caller only ever names callees it has the `subagent` tool to reach", async () => {
    const agents = await discoverAgents(agentsDir());
    const byName = new Map(agents.map((a) => [a.name, a]));
    for (const a of agents)
      for (const c of a.callableBy ?? []) {
        const caller = byName.get(c);
        if (caller) expect(caller.tools ?? ["subagent"]).toContain("subagent");
      }
  });

  test("the effective rosters, as each lineage sees them", async () => {
    const agents = await discoverAgents(agentsDir());
    const roster = (lineage: string[]) => spawnableAgents(agents, lineage).map((a) => a.name).sort();
    expect(roster([])).toEqual(Object.keys(EXPECTED).sort());
    expect(roster(["worker"])).toEqual(["librarian", "reviewer", "verifier"]);
    expect(roster(["worker", "reviewer"])).toEqual(["librarian"]);
    expect(roster(["worker", "reviewer", "librarian"])).toEqual(["explorer", "spiker", "summarizer"]);
    expect(roster(["librarian", "spiker"])).toEqual([]);
    expect(roster(["advisor"])).toEqual(["librarian"]);
    expect(roster(["explorer"])).toEqual([]);
  });
});

describe("buildChildEnv lineage stamping", () => {
  const rec = { runId: "sub-1234", agent: "librarian" };

  test("defaults to just the child, so a direct spawn is depth-1 ancestry", () => {
    expect(buildChildEnv(rec, undefined, "/run")["PI_SUBAGENT_LINEAGE"]).toBe("librarian");
  });

  test("accumulates the chain the parent passes", () => {
    expect(buildChildEnv(rec, undefined, "/run", ["worker", "librarian"])["PI_SUBAGENT_LINEAGE"]).toBe(
      "worker,librarian",
    );
  });

  test("the stamped chain is what terminates the tree one process later", () => {
    // The round trip that matters: a parent stamps, a child reads it back, and
    // the guard refuses the repeat. No arithmetic, no tuning.
    const stamped = buildChildEnv(rec, undefined, "/run", ["worker", "librarian"]);
    const asChildSees = parseLineage(stamped["PI_SUBAGENT_LINEAGE"]);
    expect(lineageRejection("librarian", ["any"], asChildSees)).toBeDefined();
    expect(lineageRejection("spiker", ["librarian"], asChildSees)).toBeUndefined();
  });
});

describe("ancestry env", () => {
  test("formatAncestry/parseAncestry round-trip", () => {
    const entries = [
      { pane: "w5:p3", runId: "sub-96ba", agent: "worker" },
      { pane: "w1:p1", runId: "", agent: "" },
    ];
    expect(parseAncestry(formatAncestry(entries))).toEqual(entries);
  });

  test("parseAncestry drops malformed entries", () => {
    expect(parseAncestry("w5:p3|sub-zz|worker;w1 p1||;w2:p2|sub-1234|")).toEqual([]);
  });

  test("childAncestry prepends this process", () => {
    expect(
      childAncestry({
        HERDR_PANE_ID: "w5:p3",
        PI_SUBAGENT_RUN_ID: "sub-96ba",
        PI_SUBAGENT_AGENT: "worker",
        [ANCESTRY_ENV]: "w1:p1||",
      } as NodeJS.ProcessEnv),
    ).toEqual([
      { pane: "w5:p3", runId: "sub-96ba", agent: "worker" },
      { pane: "w1:p1", runId: "", agent: "" },
    ]);
  });

  test("childAncestry of the orchestrator is its pane alone", () => {
    expect(childAncestry({ HERDR_PANE_ID: "w1:p1" } as NodeJS.ProcessEnv)).toEqual([
      { pane: "w1:p1", runId: "", agent: "" },
    ]);
  });

  test("childAncestry without a pane passes the chain through", () => {
    expect(
      childAncestry({ [ANCESTRY_ENV]: "w5:p3|sub-96ba|worker" } as NodeJS.ProcessEnv),
    ).toEqual([{ pane: "w5:p3", runId: "sub-96ba", agent: "worker" }]);
  });

  test("ancestorLabel names the root as the orchestrator", () => {
    expect(ancestorLabel({ pane: "w1:p1", runId: "", agent: "" })).toBe("orchestrator");
    expect(ancestorLabel({ pane: "w5:p3", runId: "sub-96ba", agent: "worker" })).toBe("worker sub-96ba");
  });
});

describe("parseAgentFile callable_by key", () => {
  test("reads both spellings; absent means orchestrator-only", () => {
    const mk = (fm: string) => parseAgentFile(`---\nname: a\n${fm}\n---\nbody`, "a.md");
    expect(mk("callable_by: librarian")?.callableBy).toEqual(["librarian"]);
    expect(mk("callable_by: librarian, advisor")?.callableBy).toEqual(["librarian", "advisor"]);
    expect(mk("callable_by:\n  - librarian")?.callableBy).toEqual(["librarian"]);
    // Absent must stay undefined — the guard reads that as orchestrator-only.
    expect(mk("model: x")?.callableBy).toBeUndefined();
  });

  test("a camelCase key does not match, as the frontmatter contract warns", () => {
    const a = parseAgentFile(`---\nname: a\ncallableBy: librarian\n---\nbody`, "a.md");
    expect(a?.callableBy).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// The answer contract (rundir.ts) — shared by both halves of the handshake
// ---------------------------------------------------------------------------

describe("qualifiesAsAnswer", () => {
  // Every agent in agent/agents/ ends its prompt with this sentence.
  const RESULT_PROMPT = "You map codebases.\n\nOnly what is inside `<result>` reaches the orchestrator.";
  const PLAIN_PROMPT = "Record one journal observation. Reply with the id you wrote.";

  test("a complete <result> element qualifies under a <result> prompt", () => {
    expect(qualifiesAsAnswer("<result>\n## Map\n- a.ts:1 — here\n</result>", RESULT_PROMPT)).toBe(true);
  });

  test("filler prose does not qualify under a <result> prompt", () => {
    // The exact text sub-c459 and sub-e987 left behind as their "answer".
    expect(qualifiesAsAnswer("I have all the evidence I need. Compiling the recon report now.", RESULT_PROMPT)).toBe(false);
  });

  test("an unclosed <result> does not qualify: a truncated report is not a report", () => {
    expect(qualifiesAsAnswer("<result>\n## Map\n- a.ts:1", RESULT_PROMPT)).toBe(false);
    expect(qualifiesAsAnswer("</result> first, then <result>", RESULT_PROMPT)).toBe(false);
  });

  test("an agent whose prompt never mentions <result> may answer in plain prose", () => {
    expect(qualifiesAsAnswer("Recorded observation obs-0007.", PLAIN_PROMPT)).toBe(true);
    expect(qualifiesAsAnswer("<result>also fine</result>", PLAIN_PROMPT)).toBe(true);
  });

  test("whitespace is never an answer, under either contract", () => {
    expect(qualifiesAsAnswer("   \n\t ", RESULT_PROMPT)).toBe(false);
    expect(qualifiesAsAnswer("   \n\t ", PLAIN_PROMPT)).toBe(false);
    expect(qualifiesAsAnswer("", undefined)).toBe(false);
  });

  test("an unreadable prompt falls back to the weaker rule rather than trapping the child", () => {
    // A historical or corrupt run has no system-prompt.md. Refusing every answer
    // there would make such a run unfinishable; accepting visible text still
    // beats the filler-line status quo.
    expect(qualifiesAsAnswer("some answer", undefined)).toBe(true);
  });

  test("requiresResultBlock reads the contract off the prompt, not off a hardcoded roster", () => {
    expect(requiresResultBlock(RESULT_PROMPT)).toBe(true);
    expect(requiresResultBlock(PLAIN_PROMPT)).toBe(false);
    expect(requiresResultBlock(undefined)).toBe(false);
  });

  test("qualifiesAsSalvage keeps a truncated report that the gate would reject", () => {
    // Every real done-arguments case was cut off mid-document: the model spent
    // its output budget on an argument it should not have been writing. Lengths
    // measured from sub-2ea3 (17419), sub-e987 (9199) and sub-c459 (7496).
    const truncated = `<result>\n## Map\n${"- `a.ts:1` — a mapped file, described at length.\n".repeat(20)}`;
    expect(truncated.length).toBeGreaterThan(400);
    // The gate refuses it, so the child is still told to write a real answer...
    expect(qualifiesAsAnswer(truncated, RESULT_PROMPT)).toBe(false);
    // ...but once the run is over, 17 KB of map beats "(no final answer)".
    expect(qualifiesAsSalvage(truncated, RESULT_PROMPT)).toBe(true);
  });

  test("qualifiesAsSalvage keeps a substantial untagged report", () => {
    // sub-c459 and sub-e987 passed 7.5 KB and 9.2 KB with no tags at all.
    const untagged = "## 1. OVERVIEW\n".padEnd(500, "x");
    expect(qualifiesAsSalvage(untagged, RESULT_PROMPT)).toBe(true);
  });

  test("qualifiesAsSalvage still rejects the filler lines this fix exists to stop", () => {
    // The actual visible "answers" of the three cases: 62, 63 and 48 chars.
    for (const filler of [
      "I have all the evidence I need. Here is the recon report.",
      "I have all the evidence I need. Compiling the recon report now.",
      "All evidence gathered. Writing the recon report.",
    ]) {
      expect(filler.length).toBeLessThan(400);
      expect(qualifiesAsSalvage(filler, RESULT_PROMPT)).toBe(false);
    }
  });

  test("qualifiesAsSalvage uses length alone, because the real cases had no tags", () => {
    // Requiring even an opening <result> was tried and would have discarded
    // sub-c459 (7.5 KB) and sub-e987 (9.2 KB), which carried no tags at all.
    expect(qualifiesAsSalvage("x".repeat(500), RESULT_PROMPT)).toBe(true);
    expect(qualifiesAsSalvage("short", RESULT_PROMPT)).toBe(false);
    expect(qualifiesAsSalvage("", RESULT_PROMPT)).toBe(false);
    // The boundary is pinned so a future tweak has to come past these tests.
    expect(qualifiesAsSalvage("y".repeat(399), RESULT_PROMPT)).toBe(false);
    expect(qualifiesAsSalvage("y".repeat(400), RESULT_PROMPT)).toBe(true);
  });

  test("both halves of the handshake share ONE visible-text extractor", async () => {
    // The gate and the parent must agree on what text they are judging, or a
    // child can pass its own gate on a message the parent reads as unanswered.
    // These two were briefly separate implementations that had already diverged
    // on string `content`; this pins them to the same function.
    const { visibleTextOf: childSide } = await import("./child-done.js");
    expect(childSide).toBe(visibleTextOf);

    const msg = {
      content: [
        { type: "thinking", thinking: "hidden" },
        { type: "text", text: "visible" },
      ],
    };
    expect(visibleTextOf(msg)).toBe("visible");
    // String content: the shape the two copies disagreed about.
    expect(visibleTextOf({ content: "  plain  " })).toBe("plain");
    expect(visibleTextOf({ content: undefined })).toBe("");
    expect(visibleTextOf({ content: 42 })).toBe("");
    expect(visibleTextOf({ content: [{ type: "text" }] })).toBe("");
  });

  test("the documented salvage bar is the exported constant", () => {
    // subagent-herdr/AGENTS.md cites SUBSTANTIAL_ANSWER_CHARS by name.
    expect(SUBSTANTIAL_ANSWER_CHARS).toBe(400);
    expect(qualifiesAsSalvage("z".repeat(SUBSTANTIAL_ANSWER_CHARS), RESULT_PROMPT)).toBe(true);
    expect(qualifiesAsSalvage("z".repeat(SUBSTANTIAL_ANSWER_CHARS - 1), RESULT_PROMPT)).toBe(false);
  });

  test("hasResultBlock accepts a multi-line body and a trailing remark", () => {
    expect(hasResultBlock("noise\n<result>\nbody\nmore\n</result>\ntrailing")).toBe(true);
    expect(hasResultBlock("no tags at all")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// herdr pane primitives (kanban side pane)
// ---------------------------------------------------------------------------

describe("splitArgs", () => {
  test("anchors an explicit pane, never --current, and never steals focus", () => {
    const args = splitArgs("w9:p1", "right", 0.7, "/repo");
    expect(args).toEqual(["pane", "split", "--pane", "w9:p1", "--direction", "right", "--ratio", "0.7", "--cwd", "/repo", "--no-focus"]);
    expect(args).not.toContain("--current");
  });
});

describe("paneRectFrom", () => {
  // The reply shape measured from `herdr pane layout --pane w9:p1` (herdr 0.9.0).
  const reply = {
    id: "cli:pane:layout",
    result: {
      layout: {
        area: { height: 69, width: 251, x: 0, y: 0 },
        panes: [
          { focused: true, pane_id: "w9:p2B", rect: { height: 69, width: 75, x: 0, y: 0 } },
          { focused: false, pane_id: "w9:p2C", rect: { height: 69, width: 176, x: 75, y: 0 } },
        ],
      },
      type: "pane_layout",
    },
  };

  test("selects the rect of the named pane", () => {
    expect(paneRectFrom(reply, "w9:p2C")).toEqual({ width: 176, height: 69 });
    expect(paneRectFrom(reply, "w9:p2B")).toEqual({ width: 75, height: 69 });
  });

  test("an absent pane or a malformed reply is null", () => {
    expect(paneRectFrom(reply, "w9:p9")).toBeNull();
    expect(paneRectFrom({ result: {} }, "w9:p2C")).toBeNull();
    expect(paneRectFrom(null, "w9:p2C")).toBeNull();
    expect(paneRectFrom({ result: { layout: { panes: [{ pane_id: "w9:p1", rect: { width: "x", height: 3 } }] } } }, "w9:p1")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// interruptRun — the subagent_tasks "interrupt" seam
// ---------------------------------------------------------------------------

describe("interruptRun", () => {
  const runningRec = (): RunRecord => ({
    runId: "sub-ab12",
    agent: "explorer",
    task: "map the repo",
    cwd: "/repo",
    paneId: "w9:p1",
    status: "running",
    startedAt: 1_000,
  });

  /** Recording effects: every herdr call is logged as [name, ...args]. */
  function makeEffects(opts?: {
    sendKeysOk?: boolean;
    idle?: boolean;
    promptOk?: boolean;
    promptError?: string | null;
    onRead?: (rec: RunRecord, callNumber: number) => void;
  }) {
    const calls: Array<[string, ...unknown[]]> = [];
    let readCalls = 0;
    const effects = {
      sendKeys: async (paneId: string, ...keys: string[]) => {
        calls.push(["sendKeys", paneId, ...keys]);
        return opts?.sendKeysOk ?? true;
      },
      waitAgentIdle: async (paneId: string, timeoutMs: number) => {
        calls.push(["waitAgentIdle", paneId, timeoutMs]);
        return opts?.idle ?? true;
      },
      sendPrompt: async (paneId: string, text: string) => {
        calls.push(["sendPrompt", paneId, text]);
        const ok = opts?.promptOk ?? true;
        return { ok, error: ok ? null : (opts?.promptError ?? "agent_blocked") };
      },
      read: async (rec: RunRecord): Promise<RunObservation> => {
        readCalls += 1;
        calls.push(["read", rec.runId, readCalls]);
        opts?.onRead?.(rec, readCalls);
        return { run: rec, pane: { kind: "none" }, result: async () => ({ found: false, answered: false, text: "" }) };
      },
    };
    return { calls, effects };
  }

  const names = (calls: Array<[string, ...unknown[]]>) => calls.map((c) => c[0]);

  test("a running run gets read → esc → bounded idle wait → replacement prompt → post-prompt read, in that exact order", async () => {
    const { calls, effects } = makeEffects();
    const r = await interruptRun(runningRec(), "new direction", 30_000, effects);
    expect(names(calls)).toEqual(["read", "sendKeys", "waitAgentIdle", "sendPrompt", "read"]);
    expect(calls[1]).toEqual(["sendKeys", "w9:p1", "esc"]);
    expect(calls[2]).toEqual(["waitAgentIdle", "w9:p1", 30_000]);
    expect(calls[3]).toEqual(["sendPrompt", "w9:p1", "new direction"]);
    expect(r).toEqual({ interrupted: true, delivered: true, status: "running" });
  });

  test("a run that finishes between the idle wait and the prompt is reported done, not running", async () => {
    const { calls, effects } = makeEffects({
      // The second read is the post-prompt one: the child finished while
      // the prompt was in flight, so the reported status must be the fresh one.
      onRead: (rec, n) => {
        if (n === 2) rec.status = "done";
      },
    });
    const r = await interruptRun(runningRec(), "new direction", 30_000, effects);
    expect(names(calls)).toEqual(["read", "sendKeys", "waitAgentIdle", "sendPrompt", "read"]);
    expect(r).toEqual({ interrupted: true, delivered: true, status: "done" });
  });

  test("a post-prompt read that throws keeps the pre-prompt status", async () => {
    const { effects } = makeEffects();
    const originalRead = effects.read;
    let n = 0;
    effects.read = async (rec) => {
      n += 1;
      if (n === 2) throw new Error("probe failed");
      return originalRead(rec);
    };
    const r = await interruptRun(runningRec(), "new direction", 30_000, effects);
    expect(r).toEqual({ interrupted: true, delivered: true, status: "running" });
  });

  test("a non-running run is rejected after read, with no key delivery and no prompt", async () => {
    const rec: RunRecord = { ...runningRec(), status: "done" };
    const { calls, effects } = makeEffects();
    const r = await interruptRun(rec, "new direction", 30_000, effects);
    expect(names(calls)).toEqual(["read"]);
    expect(r).toEqual({ interrupted: false, delivered: false, status: "done" });
  });

  test("a running run with no pane is rejected after read, with no key delivery", async () => {
    const rec: RunRecord = { ...runningRec(), paneId: undefined };
    const { calls, effects } = makeEffects();
    const r = await interruptRun(rec, "new direction", 30_000, effects);
    expect(names(calls)).toEqual(["read"]);
    expect(r).toEqual({ interrupted: false, delivered: false, status: "running" });
  });

  test("a failed Escape is an interrupt failure and never prompts", async () => {
    const { calls, effects } = makeEffects({ sendKeysOk: false });
    const r = await interruptRun(runningRec(), "new direction", 30_000, effects);
    expect(names(calls)).toEqual(["read", "sendKeys"]);
    expect(r.interrupted).toBe(false);
    expect(r.delivered).toBe(false);
    expect(r.status).toBe("running");
    expect(r.error).toBeDefined();
  });

  test("an idle timeout never sends the replacement prompt, and reads once more", async () => {
    const { calls, effects } = makeEffects({ idle: false });
    const r = await interruptRun(runningRec(), "new direction", 30_000, effects);
    expect(names(calls)).toEqual(["read", "sendKeys", "waitAgentIdle", "read"]);
    expect(r.interrupted).toBe(true);
    expect(r.delivered).toBe(false);
    expect(r.status).toBe("running");
    expect(r.error).toContain("idle");
  });

  test("a run that transitions to done while waiting reports done, with no prompt", async () => {
    const rec = runningRec();
    const { calls, effects } = makeEffects({
      idle: false,
      onRead: (r, n) => {
        if (n === 2) r.status = "done";
      },
    });
    const out = await interruptRun(rec, "new direction", 30_000, effects);
    expect(names(calls)).toEqual(["read", "sendKeys", "waitAgentIdle", "read"]);
    expect(out).toEqual({ interrupted: true, delivered: false, status: "done" });
  });

  test("a failed replacement prompt reports interrupted but not delivered, with the herdr error", async () => {
    const { calls, effects } = makeEffects({ promptOk: false, promptError: "agent_blocked" });
    const r = await interruptRun(runningRec(), "new direction", 30_000, effects);
    expect(names(calls)).toEqual(["read", "sendKeys", "waitAgentIdle", "sendPrompt"]);
    expect(r).toEqual({ interrupted: true, delivered: false, status: "running", error: "agent_blocked" });
  });

  test("an empty replacement prompt is rejected before any effect", async () => {
    const { calls, effects } = makeEffects();
    const r = await interruptRun(runningRec(), "   ", 30_000, effects);
    expect(calls).toHaveLength(0);
    expect(r.interrupted).toBe(false);
    expect(r.delivered).toBe(false);
    expect(r.status).toBe("running");
    expect(r.error).toBeDefined();
  });

  // Regression pin: the cancel arm owns no transition of its own. It routes
  // through the lifecycle, which persists the cancellation BEFORE closing the
  // pane (the ordering itself is pinned behaviourally in run-lifecycle.test.ts:
  // "cancel: mutation → saveMeta → best-effort close"). There is no
  // dispatchTasks-level seam to inject a record through, so the routing is
  // pinned in source.
  test("the cancel branch routes through lifecycle.cancel and writes nothing itself (regression)", () => {
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "index.ts"), "utf-8");
    const start = src.indexOf('case "cancel":');
    expect(start).toBeGreaterThan(-1);
    // `cancel` is the case right before `interrupt`; bound the branch at
    // `interrupt`'s start, so this pin only ever sees the cancel branch.
    const end = src.indexOf('case "interrupt":', start);
    expect(end).toBeGreaterThan(start);
    const branch = src.slice(start, end);
    expect(branch).toContain("lifecycle.cancel(rec)");
    for (const needle of ["closePane(", "rec.status =", "rec.finishedAt =", "saveMeta("]) {
      expect(branch.includes(needle), `cancel branch must not contain ${needle}`).toBe(false);
    }
    // The health-check release fires only on a real transition, so a repeated
    // cancel enqueues nothing.
    expect(branch).toContain('observation.transition?.to === "cancelled"');
  });
});

describe("waitArgs", () => {
  // The `--until <state>` argv is what both state-waits share; a regression
  // here would break the launch recovery path with every test still green.
  test("pins the argv for the idle and working forms", () => {
    expect(waitArgs("w9:p1", "idle", 30_000)).toEqual(["agent", "wait", "w9:p1", "--until", "idle", "--timeout", "30000"]);
    expect(waitArgs("w9:p1", "working", 15_000)).toEqual(["agent", "wait", "w9:p1", "--until", "working", "--timeout", "15000"]);
  });
});

describe("createTerminalResultCache", () => {
  const answer = { found: true, answered: true, text: "<result>ok</result>" };
  const record = (finishedAt: number | undefined) =>
    ({ runId: "sub-0c01", agent: "worker", task: "t", cwd: "/", status: "done", startedAt: 1, finishedAt }) as RunRecord;

  test("serves a result for the same transition", () => {
    const cache = createTerminalResultCache();
    const rec = record(100);
    cache.set(rec, answer);
    expect(cache.get(rec)).toBe(answer);
  });

  test("never serves a result cached before a later transition (a revival stamps a new finishedAt)", () => {
    const cache = createTerminalResultCache();
    const failed = record(100);
    cache.set(failed, { found: true, answered: false, text: "" });
    // The same run, revived failed → done by a late <result>: the lifecycle
    // stamped a fresh finishedAt, so the stale unanswered result is not served.
    const revived = { ...failed, status: "done", finishedAt: 200 } as RunRecord;
    expect(cache.get(revived)).toBeUndefined();
  });

  test("delete retires the entry; size tracks live entries", () => {
    const cache = createTerminalResultCache();
    cache.set(record(100), answer);
    expect(cache.size).toBe(1);
    cache.delete("sub-0c01");
    expect(cache.size).toBe(0);
    expect(cache.get(record(100))).toBeUndefined();
  });
});
