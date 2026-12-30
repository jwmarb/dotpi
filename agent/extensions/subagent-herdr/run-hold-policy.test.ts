import { describe, expect, test } from "bun:test";
import {
  childAsyncWaitIdentity,
  createRunHoldPolicy,
  hasActiveChildReplyWait,
  hasDurableChildHold,
  isOwnedAsyncWaitHold,
  isOwnedPlanReviewHold,
  replyWaitKey,
  syncChildAsyncWaitHold,
  type ChildAsyncWaitIdentity,
  type RunHoldPolicyEffects,
} from "./run-hold-policy.js";
import { generateReplyKeyPair, makeRunHold, type PlanPointer, type RunHold, type RunRecord } from "./rundir.js";

const NONCE = "0123456789abcdef0123456789abcdef";
const CURRENT_KEY = "11".repeat(32);
const OLD_KEY = "22".repeat(32);

const rec = (runId: string): RunRecord =>
  ({ runId, agent: "worker", ownerPane: "w1:p1", paneId: "w1:p1", startedAt: 1_000 }) as RunRecord;

const planReviewHold = (overrides: Partial<Parameters<typeof makeRunHold>[0]> = {}): RunHold =>
  makeRunHold({
    kind: "plan-review",
    createdAt: 1_000,
    ownerPane: "w1:p1",
    ownerRunId: "sub-0001",
    target: "orchestrator",
    targetPane: "w1:pRoot",
    targetRunId: "",
    nonce: NONCE,
    ...overrides,
  });

const replyWaitHold = (overrides: Partial<Parameters<typeof makeRunHold>[0]> = {}): RunHold =>
  makeRunHold({
    kind: "reply-wait",
    createdAt: 1_000,
    ownerPane: "w1:p1",
    ownerRunId: "sub-0001",
    target: "orchestrator",
    targetPane: "w1:pRoot",
    targetRunId: "",
    nonce: NONCE,
    targetPublicKey: CURRENT_KEY,
    ...overrides,
  });

const asyncWaitHold = (overrides: Partial<Parameters<typeof makeRunHold>[0]> = {}): RunHold =>
  makeRunHold({
    kind: "async-wait",
    createdAt: 1_000,
    ownerPane: "w1:p1",
    ownerRunId: "sub-0001",
    target: "parent",
    targetPane: "w1:p1",
    targetRunId: "sub-0001",
    watchIds: ["halt-1"],
    ...overrides,
  });

function policyWith(holds: readonly RunHold[], overrides: Partial<RunHoldPolicyEffects> = {}) {
  const effects: RunHoldPolicyEffects = {
    runDirOf: (id) => `/runs/${id}`,
    readHoldState: () => ({ holds }),
    readLiveWatches: () => undefined,
    removeAllHolds: () => {},
    isOwned: () => true,
    now: () => 2_000,
    ...overrides,
  };
  return createRunHoldPolicy(effects);
}

const identity: ChildAsyncWaitIdentity = {
  ownerPane: "w1:p1",
  ownerRunId: "sub-0001",
  target: "parent",
  targetPane: "w1:p1",
  targetRunId: "sub-0001",
};

describe("createRunHoldPolicy", () => {
  test("isHeld counts an expired-but-present hold", () => {
    const expired = makeRunHold({
      kind: "plan-review",
      createdAt: 1_000,
      ownerPane: "w1:p1",
      target: "orchestrator",
      targetPane: "w1:pRoot",
    });
    const policy = createRunHoldPolicy({
      runDirOf: (id) => `/runs/${id}`,
      readHoldState: () => ({ holds: [expired] }),
      readLiveWatches: () => undefined,
      removeAllHolds: () => {},
      isOwned: () => true,
      now: () => expired.timeoutAt,
    });
    expect(policy.isHeld(rec("sub-0001"))).toBe(true);
    expect(policy.hasAnyHold("/runs/sub-0001")).toBe(true);
  });

  test("isHeld and hasAnyHold are false with no holds", () => {
    const policy = policyWith([]);
    expect(policy.isHeld(rec("sub-0001"))).toBe(false);
    expect(policy.hasAnyHold("/runs/sub-0001")).toBe(false);
  });

  test("isPlanReviewHeld is false for an expired plan-review hold and true for an active one", () => {
    const expired = planReviewHold();
    expect(policyWith([expired], { now: () => expired.timeoutAt }).isPlanReviewHeld(rec("sub-0001"))).toBe(false);
    expect(policyWith([expired], { now: () => 2_000 }).isPlanReviewHeld(rec("sub-0001"))).toBe(true);
    expect(policyWith([asyncWaitHold()], { now: () => 2_000 }).isPlanReviewHeld(rec("sub-0001"))).toBe(false);
  });

  test("clearOnTerminal removes only owned runs", () => {
    const removed: string[] = [];
    const policy = policyWith([], {
      isOwned: (r) => r.runId === "sub-0001",
      removeAllHolds: (dir) => {
        removed.push(dir);
      },
    });
    policy.clearOnTerminal(rec("sub-0001"));
    policy.clearOnTerminal(rec("sub-9999"));
    expect(removed).toEqual(["/runs/sub-0001"]);
  });

  test("clearOnTerminal swallows removeAllHolds throws", () => {
    const policy = policyWith([], {
      removeAllHolds: () => {
        throw new Error("lock timeout");
      },
    });
    expect(() => policy.clearOnTerminal(rec("sub-0001"))).not.toThrow();
  });

  describe("evaluateExpiry", () => {
    const sender = { pane: "w1:pRoot", runId: "" };

    test("returns none when nothing is stale or expired", () => {
      const policy = policyWith([replyWaitHold()]);
      expect(policy.evaluateExpiry(rec("sub-0001"), sender, CURRENT_KEY, 2_000)).toEqual({ kind: "none" });
    });

    test("returns reply-key-rotated only for a sole stale reply-wait", () => {
      const stale = replyWaitHold({ targetPublicKey: OLD_KEY });
      const policy = policyWith([stale]);
      expect(policy.evaluateExpiry(rec("sub-0001"), sender, CURRENT_KEY, 2_000)).toEqual({
        kind: "cancel",
        cause: "reply-key-rotated",
        diagnostic:
          "reply wait key rotated: the parent restarted with a new reply-signing key and the hold's stamped target public key no longer matches; cancelled instead of waiting for the reply-wait timeout",
      });
    });

    test("a non-sole stale reply-wait falls through to expiry", () => {
      const stale = replyWaitHold({ targetPublicKey: OLD_KEY });
      const other = replyWaitHold({
        target: "parent",
        targetPane: "w1:pOther",
        targetRunId: "sub-9999",
        nonce: "0123456789abcdef0123456789abcdee",
      });
      expect(policyWith([stale, other]).evaluateExpiry(rec("sub-0001"), sender, CURRENT_KEY, 2_000)).toEqual({ kind: "none" });
      // The plan hold expires 500 ms before the reply-waits, so at its
      // deadline the stale wait is still live but non-sole, and expiry
      // (not key rotation) decides.
      const expiredPlan = planReviewHold({ createdAt: 500 });
      expect(
        policyWith([stale, other, expiredPlan]).evaluateExpiry(rec("sub-0001"), sender, CURRENT_KEY, expiredPlan.timeoutAt),
      ).toEqual({ kind: "cancel", cause: "review-timeout", diagnostic: "plan review timed out" });
    });

    test("maps expired holds to review-timeout, cancelled and reply-timeout", () => {
      const plan = planReviewHold();
      expect(policyWith([plan]).evaluateExpiry(rec("sub-0001"), sender, CURRENT_KEY, plan.timeoutAt)).toEqual({
        kind: "cancel",
        cause: "review-timeout",
        diagnostic: "plan review timed out",
      });
      const asyncHold = asyncWaitHold();
      expect(policyWith([asyncHold]).evaluateExpiry(rec("sub-0001"), sender, CURRENT_KEY, asyncHold.timeoutAt)).toEqual({
        kind: "cancel",
        cause: "cancelled",
        diagnostic: "async wait timed out",
      });
      const reply = replyWaitHold();
      expect(policyWith([reply]).evaluateExpiry(rec("sub-0001"), sender, CURRENT_KEY, reply.timeoutAt)).toEqual({
        kind: "cancel",
        cause: "reply-timeout",
        diagnostic: "reply wait timed out",
      });
    });

    test("a sole stale reply-wait wins over an expired hold", () => {
      const stale = replyWaitHold({ targetPublicKey: OLD_KEY });
      const expiredPlan = planReviewHold({ createdAt: 500 });
      const result = policyWith([stale, expiredPlan]).evaluateExpiry(rec("sub-0001"), sender, CURRENT_KEY, expiredPlan.timeoutAt);
      expect(result).toMatchObject({ kind: "cancel", cause: "reply-key-rotated" });
    });
  });

  describe("prepareReplyMessage", () => {
    const sender = { pane: "w1:pRoot", runId: "" };
    const keyPair = generateReplyKeyPair();
    const keys = { publicKey: keyPair.publicKey, privateKey: keyPair.privateKey };

    test("returns plain when there is no active reply-wait", () => {
      expect(policyWith([]).prepareReplyMessage(rec("sub-0001"), sender, keys, "hello", 2_000)).toEqual({ kind: "plain" });
      const expired = replyWaitHold();
      expect(policyWith([expired]).prepareReplyMessage(rec("sub-0001"), sender, keys, "hello", expired.timeoutAt)).toEqual({
        kind: "plain",
      });
    });

    test("returns a signed message for an active reply-wait", () => {
      const result = policyWith([replyWaitHold({ targetPublicKey: keyPair.publicKey })]).prepareReplyMessage(rec("sub-0001"), sender, keys, "approved", 2_000);
      expect(result.kind).toBe("signed");
      if (result.kind === "signed") {
        expect(result.text.startsWith("[subagent-reply] ")).toBe(true);
        expect(result.text).toContain("approved");
      }
    });

    test("returns plain when wrapReply returns null for an active reply-wait", () => {
      const policy = policyWith([replyWaitHold({ targetPublicKey: keyPair.publicKey })], {
        wrapReply: () => null,
      });
      expect(policy.prepareReplyMessage(rec("sub-0001"), sender, keys, "hello", 2_000)).toEqual({ kind: "plain" });
    });

    test("returns key-rotated with soleLiveReplyWait for a stale reply-wait", () => {
      const stale = replyWaitHold({ targetPublicKey: OLD_KEY });
      expect(policyWith([stale]).prepareReplyMessage(rec("sub-0001"), sender, keys, "hello", 2_000)).toEqual({
        kind: "key-rotated",
        soleLiveReplyWait: true,
      });
      const other = replyWaitHold({
        target: "parent",
        targetPane: "w1:pOther",
        targetRunId: "sub-9999",
        nonce: "0123456789abcdef0123456789abcdee",
      });
      expect(policyWith([stale, other]).prepareReplyMessage(rec("sub-0001"), sender, keys, "hello", 2_000)).toEqual({
        kind: "key-rotated",
        soleLiveReplyWait: false,
      });
    });
  });

  describe("approveHoldRefusal", () => {
    test("returns no active plan-review hold when none is active", () => {
      expect(policyWith([replyWaitHold()]).approveHoldRefusal(rec("sub-0001"), 2_000)).toBe("no active plan-review hold");
    });

    test("returns the reply-wait refusal before the async-wait check", () => {
      expect(policyWith([planReviewHold(), replyWaitHold()]).approveHoldRefusal(rec("sub-0001"), 2_000)).toBe(
        "an active reply-wait is still waiting",
      );
    });

    test("returns the async-wait refusal when readLiveWatches returns undefined", () => {
      const policy = policyWith([planReviewHold(), asyncWaitHold()], { readLiveWatches: () => undefined });
      expect(policy.approveHoldRefusal(rec("sub-0001"), 2_000)).toBe("an active async-wait is still waiting");
    });

    test("treats an async-wait as stale when live watches do not match, and active when they do", () => {
      expect(
        policyWith([planReviewHold(), asyncWaitHold()], { readLiveWatches: () => [] }).approveHoldRefusal(rec("sub-0001"), 2_000),
      ).toBeUndefined();
      expect(
        policyWith([planReviewHold(), asyncWaitHold()], { readLiveWatches: () => ["other"] }).approveHoldRefusal(
          rec("sub-0001"),
          2_000,
        ),
      ).toBeUndefined();
      expect(
        policyWith([planReviewHold(), asyncWaitHold()], { readLiveWatches: () => ["halt-1"] }).approveHoldRefusal(
          rec("sub-0001"),
          2_000,
        ),
      ).toBe("an active async-wait is still waiting");
    });

    test("returns undefined when only an active plan-review hold is present", () => {
      expect(policyWith([planReviewHold()]).approveHoldRefusal(rec("sub-0001"), 2_000)).toBeUndefined();
    });
  });

  describe("matchesPlanPointerHold", () => {
    const pointer: PlanPointer = { runId: "sub-0001", nonce: NONCE, at: 1_000, hash: "a".repeat(64) };

    test("requires exactly one exact tuple match", () => {
      const policy = policyWith([planReviewHold()]);
      expect(policy.matchesPlanPointerHold("/runs/sub-0001", pointer, "w1:p1", "w1:pRoot", 2_000)).toBe(true);
      expect(policy.matchesPlanPointerHold("/runs/sub-0001", pointer, undefined, "w1:pRoot", 2_000)).toBe(true);
    });

    test("rejects mismatches and duplicates", () => {
      const policy = policyWith([planReviewHold()]);
      expect(policy.matchesPlanPointerHold("/runs/sub-0001", pointer, "w1:pOther", "w1:pRoot", 2_000)).toBe(false);
      expect(policy.matchesPlanPointerHold("/runs/sub-0001", pointer, "w1:p1", "w1:pOther", 2_000)).toBe(false);
      expect(policy.matchesPlanPointerHold("/runs/sub-0001", { ...pointer, nonce: "0123456789abcdef0123456789abcdee" }, "w1:p1", "w1:pRoot", 2_000)).toBe(false);
      expect(policy.matchesPlanPointerHold("/runs/sub-0001", { ...pointer, at: 999 }, "w1:p1", "w1:pRoot", 2_000)).toBe(false);
      expect(policy.matchesPlanPointerHold("/runs/sub-0001", pointer, "w1:p1", "w1:pRoot", planReviewHold().timeoutAt)).toBe(false);
      expect(policyWith([planReviewHold(), planReviewHold()]).matchesPlanPointerHold("/runs/sub-0001", pointer, "w1:p1", "w1:pRoot", 2_000)).toBe(false);
    });
  });
});

describe("child hold identity helpers", () => {
  test("replyWaitKey keys on the full hold identity", () => {
    const hold = replyWaitHold();
    expect(replyWaitKey(hold)).toBe(
      ["reply-wait", NONCE, "orchestrator", "w1:pRoot", "", "w1:p1", "sub-0001"].join("\0"),
    );
    expect(replyWaitKey(hold)).not.toBe(replyWaitKey({ ...hold, targetPane: "w1:pOther" }));
    expect(replyWaitKey(hold)).not.toBe(replyWaitKey({ ...hold, ownerRunId: undefined }));
  });

  test("childAsyncWaitIdentity stamps owner and target run ids exactly", () => {
    expect(childAsyncWaitIdentity({ HERDR_PANE_ID: "w1:p1", PI_SUBAGENT_RUN_ID: "sub-0001" })).toEqual(identity);
    const noRunId = childAsyncWaitIdentity({ HERDR_PANE_ID: "w1:p1" });
    expect(noRunId).toEqual({ ownerPane: "w1:p1", target: "parent", targetPane: "w1:p1" });
    expect(noRunId && "ownerRunId" in noRunId).toBe(false);
    expect(noRunId && "targetRunId" in noRunId).toBe(false);
    const invalid = childAsyncWaitIdentity({ HERDR_PANE_ID: "w1:p1", PI_SUBAGENT_RUN_ID: "bad" });
    expect(invalid?.ownerRunId).toBeUndefined();
    expect(invalid?.targetRunId).toBe("bad");
    expect(childAsyncWaitIdentity({ PI_SUBAGENT_RUN_ID: "sub-0001" })).toBeUndefined();
  });

  test("isOwnedAsyncWaitHold requires the exact async-wait tuple", () => {
    expect(isOwnedAsyncWaitHold(asyncWaitHold(), identity)).toBe(true);
    expect(isOwnedAsyncWaitHold(asyncWaitHold({ ownerRunId: "sub-9999" }), identity)).toBe(false);
    expect(isOwnedAsyncWaitHold(asyncWaitHold({ targetPane: "w1:pOther" }), identity)).toBe(false);
    expect(isOwnedAsyncWaitHold(planReviewHold(), identity)).toBe(false);
  });

  test("isOwnedPlanReviewHold requires the exact plan-review tuple and in-time", () => {
    const params = { ownerPane: "w1:p1", ownerRunId: "sub-0001", routePane: "w1:pRoot", targetRunId: "", now: 2_000 };
    expect(isOwnedPlanReviewHold(planReviewHold(), params)).toBe(true);
    expect(isOwnedPlanReviewHold(planReviewHold(), { ...params, now: planReviewHold().timeoutAt })).toBe(false);
    expect(isOwnedPlanReviewHold(planReviewHold(), { ...params, routePane: "w1:pOther" })).toBe(false);
    expect(isOwnedPlanReviewHold(planReviewHold(), { ...params, ownerRunId: undefined })).toBe(false);
    expect(isOwnedPlanReviewHold(planReviewHold(), { ...params, targetRunId: "sub-0001" })).toBe(false);
  });

  test("hasActiveChildReplyWait skips delivered, expired and unreadable holds", () => {
    const hold = replyWaitHold();
    const store = { readHolds: () => [hold] };
    expect(hasActiveChildReplyWait(store, "/runs/sub-0001", 2_000, new Set())).toBe(true);
    expect(hasActiveChildReplyWait(store, "/runs/sub-0001", 2_000, new Set([replyWaitKey(hold)]))).toBe(false);
    expect(hasActiveChildReplyWait(store, "/runs/sub-0001", hold.timeoutAt, new Set())).toBe(false);
    expect(hasActiveChildReplyWait({}, "/runs/sub-0001", 2_000, new Set())).toBe(false);
    expect(hasActiveChildReplyWait(store, undefined, 2_000, new Set())).toBe(false);
    expect(
      hasActiveChildReplyWait(
        {
          readHolds: () => {
            throw new Error("unreadable");
          },
        },
        "/runs/sub-0001",
        2_000,
        new Set(),
      ),
    ).toBe(false);
  });

  test("hasDurableChildHold requires a watch-matching async-wait or an owned plan-review", () => {
    const base = {
      runDir: "/runs/sub-0001",
      identity,
      watches: ["halt-1"] as readonly string[],
      rootPane: "w1:pRoot",
      ownerPane: "w1:p1",
      ownerRunId: "sub-0001",
      rootTargetRunId: "",
      now: 2_000,
    };
    expect(hasDurableChildHold({ readHolds: () => [asyncWaitHold()] }, base)).toBe(true);
    expect(hasDurableChildHold({ readHolds: () => [asyncWaitHold()] }, { ...base, watches: ["halt-2"] })).toBe(false);
    expect(hasDurableChildHold({ readHolds: () => [asyncWaitHold()] }, { ...base, watches: undefined })).toBe(false);
    expect(hasDurableChildHold({ readHolds: () => [planReviewHold()] }, base)).toBe(true);
    expect(hasDurableChildHold({ readHolds: () => [planReviewHold()] }, { ...base, rootPane: undefined })).toBe(false);
    expect(
      hasDurableChildHold(
        {
          readHolds: () => {
            throw new Error("unreadable");
          },
        },
        base,
      ),
    ).toBe(false);
  });
});

describe("syncChildAsyncWaitHold", () => {
  const buildHold = (now: number, watches: readonly string[]): RunHold =>
    makeRunHold({
      kind: "async-wait",
      createdAt: now,
      ownerPane: identity.ownerPane,
      ownerRunId: identity.ownerRunId,
      target: "parent",
      targetPane: identity.targetPane,
      targetRunId: identity.targetRunId,
      watchIds: watches,
    });

  test("a present clearHold returning false after watches clear is retry", () => {
    const identityIn = {
      ownerPane: "w1:p1",
      ownerRunId: "sub-0001",
      target: "parent" as const,
      targetPane: "w1:p1",
      targetRunId: "sub-0001",
    };
    const ownedAsyncWait: RunHold = makeRunHold({
      kind: "async-wait",
      createdAt: 1_000,
      ownerPane: "w1:p1",
      ownerRunId: "sub-0001",
      target: "parent",
      targetPane: "w1:p1",
      targetRunId: "sub-0001",
      watchIds: ["halt-1"],
    });
    const result = syncChildAsyncWaitHold(
      { readHolds: () => [ownedAsyncWait], clearHold: () => false },
      { runDir: "/runs/sub-0001", identity: identityIn, watches: [], buildHold, now: () => 2_000 },
    );
    expect(result).toBe("retry");
  });

  test("returns held when an owned hold already matches the watches in order", () => {
    let writes = 0;
    const result = syncChildAsyncWaitHold(
      {
        readHolds: () => [asyncWaitHold({ watchIds: ["halt-1", "halt-2"] })],
        writeHold: () => {
          writes += 1;
          return true;
        },
      },
      { runDir: "/runs/sub-0001", identity, watches: ["halt-1", "halt-2"], buildHold, now: () => 2_000 },
    );
    expect(result).toBe("held");
    expect(writes).toBe(0);
  });

  test("an out-of-order existing hold does not count as matching", () => {
    const result = syncChildAsyncWaitHold(
      { readHolds: () => [asyncWaitHold({ watchIds: ["halt-2", "halt-1"] })] },
      { runDir: "/runs/sub-0001", identity, watches: ["halt-1", "halt-2"], buildHold, now: () => 2_000 },
    );
    expect(result).toBe("retry");
  });

  test("writes and re-reads when no owned hold matches", () => {
    let state: readonly RunHold[] = [];
    const result = syncChildAsyncWaitHold(
      {
        readHolds: () => state,
        writeHold: (_dir, hold) => {
          state = [hold];
          return true;
        },
      },
      { runDir: "/runs/sub-0001", identity, watches: ["halt-1"], buildHold, now: () => 2_000 },
    );
    expect(result).toBe("held");
  });

  test("present false or throwing writeHold is retry, as is a mismatched re-read", () => {
    const params = { runDir: "/runs/sub-0001", identity, watches: ["halt-1"] as readonly string[], buildHold, now: () => 2_000 };
    expect(syncChildAsyncWaitHold({ readHolds: () => [], writeHold: () => false }, params)).toBe("retry");
    expect(
      syncChildAsyncWaitHold(
        {
          readHolds: () => [],
          writeHold: () => {
            throw new Error("disk");
          },
        },
        params,
      ),
    ).toBe("retry");
    expect(
      syncChildAsyncWaitHold({ readHolds: () => [asyncWaitHold({ watchIds: ["other"] })], writeHold: () => true }, params),
    ).toBe("retry");
  });

  test("foreign same-kind holds are never cleared or read as owned", () => {
    const foreign = asyncWaitHold({ ownerPane: "w1:pOther", ownerRunId: "sub-9999", targetPane: "w1:pOther", targetRunId: "sub-9999" });
    let clears = 0;
    expect(
      syncChildAsyncWaitHold(
        {
          readHolds: () => [foreign],
          clearHold: () => {
            clears += 1;
            return true;
          },
        },
        { runDir: "/runs/sub-0001", identity, watches: [], buildHold, now: () => 2_000 },
      ),
    ).toBe("cleared");
    expect(clears).toBe(0);
    const written: RunHold[] = [];
    let foreignState: readonly RunHold[] = [foreign];
    expect(
      syncChildAsyncWaitHold(
        {
          readHolds: () => foreignState,
          writeHold: (_dir, hold) => {
            written.push(hold);
            foreignState = [...foreignState, hold];
            return true;
          },
        },
        { runDir: "/runs/sub-0001", identity, watches: ["halt-1"], buildHold, now: () => 2_000 },
      ),
    ).toBe("held");
    expect(written).toHaveLength(1);
  });

  test("fails open on a zero-watch clear only when clearHold is absent", () => {
    expect(
      syncChildAsyncWaitHold({ readHolds: () => [asyncWaitHold()] }, { runDir: "/runs/sub-0001", identity, watches: [], buildHold, now: () => 2_000 }),
    ).toBe("cleared");
    expect(syncChildAsyncWaitHold({}, { runDir: "/runs/sub-0001", identity, watches: [], buildHold, now: () => 2_000 })).toBe("cleared");
    expect(
      syncChildAsyncWaitHold({ readHolds: () => [] }, { runDir: "/runs/sub-0001", identity, watches: ["halt-1"], buildHold, now: () => 2_000 }),
    ).toBe("retry");
  });

  test("zero-watch clear retries on throwing read or clear, and on a hold that survives clearing", () => {
    expect(
      syncChildAsyncWaitHold(
        {
          readHolds: () => {
            throw new Error("unreadable");
          },
        },
        { runDir: "/runs/sub-0001", identity, watches: [], buildHold, now: () => 2_000 },
      ),
    ).toBe("retry");
    expect(
      syncChildAsyncWaitHold(
        {
          readHolds: () => [asyncWaitHold()],
          clearHold: () => {
            throw new Error("disk");
          },
        },
        { runDir: "/runs/sub-0001", identity, watches: [], buildHold, now: () => 2_000 },
      ),
    ).toBe("retry");
    expect(
      syncChildAsyncWaitHold(
        { readHolds: () => [asyncWaitHold()], clearHold: () => true },
        { runDir: "/runs/sub-0001", identity, watches: [], buildHold, now: () => 2_000 },
      ),
    ).toBe("retry");
  });

  test("missing runDir or identity fails closed with pending watches and open with none", () => {
    expect(syncChildAsyncWaitHold({}, { runDir: undefined, identity, watches: ["halt-1"], buildHold, now: () => 2_000 })).toBe("retry");
    expect(syncChildAsyncWaitHold({}, { runDir: undefined, identity, watches: [], buildHold, now: () => 2_000 })).toBe("cleared");
    expect(syncChildAsyncWaitHold({}, { runDir: "/runs/sub-0001", identity: undefined, watches: ["halt-1"], buildHold, now: () => 2_000 })).toBe("retry");
  });
});
