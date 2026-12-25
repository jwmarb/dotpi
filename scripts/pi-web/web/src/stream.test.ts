import { describe, expect, test } from "vitest";
import { applyTranscriptDelta, initialTranscriptState, setTranscriptFollow, type TranscriptEntry } from "./stream";

const user = (id: string, text: string): TranscriptEntry => ({ kind: "message", ts: "t", id, role: "user", text });
const assistant = (id: string, text: string): TranscriptEntry => ({ kind: "message", ts: "t", id, role: "assistant", text });

describe("applyTranscriptDelta", () => {
  test("appending the same delta twice is idempotent, deduplicated by stable entry id", () => {
    const state = initialTranscriptState("w5:p1");
    const delta = { pane: "w5:p1", kind: "append" as const, entries: [user("e1", "hi"), assistant("e2", "hello")], reset: false };
    const once = applyTranscriptDelta(state, delta);
    expect(once.entries.map((e) => e.id)).toEqual(["e1", "e2"]);
    const twice = applyTranscriptDelta(once, delta);
    expect(twice.entries).toHaveLength(2);
    expect(twice.entries.map((e) => e.id)).toEqual(["e1", "e2"]);
  });

  test("reset:true clears entries and sets needsSnapshot", () => {
    const state = applyTranscriptDelta(initialTranscriptState("w5:p1"), {
      pane: "w5:p1", kind: "append", entries: [user("e1", "hi")], reset: false,
    });
    const reset = applyTranscriptDelta(state, { pane: "w5:p1", kind: "rewrite", entries: [], reset: true });
    expect(reset.entries).toEqual([]);
    expect(reset.needsSnapshot).toBe(true);
  });

  test("a delta for another pane is ignored", () => {
    const state = initialTranscriptState("w5:p1");
    const next = applyTranscriptDelta(state, { pane: "w5:p2", kind: "append", entries: [user("e1", "hi")], reset: false });
    expect(next.entries).toEqual([]);
    expect(next.pane).toBe("w5:p1");
  });

  test("append marks lifecycle streaming; a duplicate replay does not grow entries", () => {
    const state = initialTranscriptState("w5:p1");
    const delta = { pane: "w5:p1", kind: "append" as const, entries: [user("e1", "hi")], reset: false };
    const streamed = applyTranscriptDelta(state, delta);
    expect(streamed.lifecycle).toBe("streaming");
    const replayed = applyTranscriptDelta(streamed, delta);
    expect(replayed.entries).toHaveLength(1);
  });

  test("setTranscriptFollow toggles follow without touching entries", () => {
    const state = applyTranscriptDelta(initialTranscriptState("w5:p1"), {
      pane: "w5:p1", kind: "append", entries: [user("e1", "hi")], reset: false,
    });
    const unfollowed = setTranscriptFollow(state, false);
    expect(unfollowed.follow).toBe(false);
    expect(unfollowed.entries).toHaveLength(1);
    expect(setTranscriptFollow(unfollowed, true).follow).toBe(true);
  });

  test("reset then a nonempty append keeps needsSnapshot true (append does not synthesize a snapshot)", () => {
    const reset = applyTranscriptDelta(initialTranscriptState("w5:p1"), {
      pane: "w5:p1", kind: "rewrite", entries: [], reset: true,
    });
    expect(reset.needsSnapshot).toBe(true);
    const appended = applyTranscriptDelta(reset, {
      pane: "w5:p1", kind: "append", entries: [user("e1", "hi")], reset: false,
    });
    expect(appended.needsSnapshot).toBe(true);
  });

  test("a non-reset rewrite after reset preserves needsSnapshot", () => {
    const reset = applyTranscriptDelta(initialTranscriptState("w5:p1"), {
      pane: "w5:p1", kind: "rewrite", entries: [], reset: true,
    });
    const rewritten = applyTranscriptDelta(reset, {
      pane: "w5:p1", kind: "rewrite", entries: [user("e1", "hi")], reset: false,
    });
    expect(rewritten.entries.map((e) => e.id)).toEqual(["e1"]);
    expect(rewritten.needsSnapshot).toBe(true);
  });

  test("initial state is idle, following, and needs no snapshot", () => {
    const state = initialTranscriptState("w5:p1");
    expect(state).toEqual({ pane: "w5:p1", entries: [], follow: true, needsSnapshot: false, lifecycle: "idle" });
  });
});
