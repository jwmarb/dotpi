/**
 * Contract tests for the pending-watch registry (lib/on-halt-watches.ts).
 *
 * The registry is the cross-extension pause signal: on-halt publishes, the
 * ralph-loop reads. These tests pin the Set semantics the loop relies on —
 * the pending set moves with track/release, and every operation is
 * idempotent so a duplicate settle can never drop a live id or resurrect
 * a retired one.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import {
	pendingWatchIds,
	pendingWatchIdsForSession,
	pendingUntaggedWatchIds,
	releaseWatch,
	resetWatchesForTesting,
	trackWatch,
} from "./on-halt-watches.js";

beforeEach(resetWatchesForTesting);

describe("on-halt watch registry", () => {
	test("trackWatch adds each id to the pending set", () => {
		expect(pendingWatchIds().length).toBe(0);
		trackWatch("halt-1");
		expect(pendingWatchIds().length).toBe(1);
		trackWatch("halt-2");
		expect(pendingWatchIds().length).toBe(2);
	});

	test("releasing an unknown id changes nothing", () => {
		trackWatch("halt-1");
		releaseWatch("halt-99");
		expect(pendingWatchIds().length).toBe(1);
	});

	test("a double release is idempotent: a retired id stays retired", () => {
		trackWatch("halt-1");
		releaseWatch("halt-1");
		releaseWatch("halt-1");
		expect(pendingWatchIds().length).toBe(0);
	});

	test("resetWatchesForTesting clears every pending id", () => {
		trackWatch("halt-1");
		trackWatch("halt-2");
		expect(pendingWatchIds().length).toBe(2);
		resetWatchesForTesting();
		expect(pendingWatchIds().length).toBe(0);
	});

	test("pendingWatchIds lists every pending id, in insertion order", () => {
		expect(pendingWatchIds()).toEqual([]);
		trackWatch("halt-2");
		trackWatch("halt-1");
		expect(pendingWatchIds()).toEqual(["halt-2", "halt-1"]);
		releaseWatch("halt-2");
		expect(pendingWatchIds()).toEqual(["halt-1"]);
	});

	test("pendingWatchIds never repeats an id the registry already holds", () => {
		trackWatch("halt-1");
		trackWatch("halt-1");
		expect(pendingWatchIds()).toEqual(["halt-1"]);
	});

	test("tagged watches are filtered by root session and legacy or foreign entries are ignored", () => {
		trackWatch("halt-1", "root-a");
		trackWatch("halt-2", "root-b");
		trackWatch("halt-3");
		trackWatch("halt-4", "bad id!");
		trackWatch("halt-5", "root-a");
		expect(pendingWatchIds()).toEqual(["halt-1", "halt-2", "halt-3", "halt-4", "halt-5"]);
		expect(pendingWatchIdsForSession("root-a")).toEqual(["halt-1", "halt-5"]);
		expect(pendingWatchIdsForSession("root-b")).toEqual(["halt-2"]);
		expect(pendingWatchIdsForSession("root-unknown")).toEqual([]);
		expect(pendingWatchIdsForSession("bad id!")).toEqual([]);
		expect(pendingWatchIdsForSession("")).toEqual([]);
	});

	test("track and release remain idempotent with session tags and insertion order", () => {
		trackWatch("halt-2", "root-a");
		trackWatch("halt-1", "root-b");
		// A duplicate track must not replace an existing valid owner or move the id.
		trackWatch("halt-2", "root-b");
		trackWatch("halt-2");
		expect(pendingWatchIds()).toEqual(["halt-2", "halt-1"]);
		expect(pendingWatchIdsForSession("root-a")).toEqual(["halt-2"]);
		expect(pendingWatchIdsForSession("root-b")).toEqual(["halt-1"]);
		// An untagged entry gains a tag on a later valid track, without moving.
		trackWatch("halt-3");
		trackWatch("halt-3", "root-a");
		expect(pendingWatchIds()).toEqual(["halt-2", "halt-1", "halt-3"]);
		expect(pendingWatchIdsForSession("root-a")).toEqual(["halt-2", "halt-3"]);
		releaseWatch("halt-1");
		releaseWatch("halt-1");
		releaseWatch("halt-99");
		expect(pendingWatchIds()).toEqual(["halt-2", "halt-3"]);
		// Re-tracking a released id appends it as a fresh entry.
		trackWatch("halt-1", "root-a");
		expect(pendingWatchIds()).toEqual(["halt-2", "halt-3", "halt-1"]);
		expect(pendingWatchIdsForSession("root-a")).toEqual(["halt-2", "halt-3", "halt-1"]);
	});

	test("legacy Set registry entries remain readable but untagged", () => {
		(globalThis as Record<symbol, unknown>)[Symbol.for("dotpi.on-halt.watches")] = new Set([
			"halt-legacy-1",
			"halt-legacy-2",
		]);
		expect(pendingWatchIds()).toEqual(["halt-legacy-1", "halt-legacy-2"]);
		expect(pendingWatchIdsForSession("root-a")).toEqual([]);
		trackWatch("halt-new", "root-a");
		expect(pendingWatchIds()).toEqual(["halt-legacy-1", "halt-legacy-2", "halt-new"]);
		expect(pendingWatchIdsForSession("root-a")).toEqual(["halt-new"]);
		releaseWatch("halt-legacy-1");
		expect(pendingWatchIds()).toEqual(["halt-legacy-2", "halt-new"]);
	});
  });

  test("pendingUntaggedWatchIds returns only untagged ids, in insertion order", () => {
    trackWatch("halt-1", "root-a");
    trackWatch("halt-2");
    trackWatch("halt-3", "root-b");
    trackWatch("halt-4", "bad id!"); // stored untagged
    trackWatch("halt-5");
    expect(pendingUntaggedWatchIds()).toEqual(["halt-2", "halt-4", "halt-5"]);
    releaseWatch("halt-2");
    expect(pendingUntaggedWatchIds()).toEqual(["halt-4", "halt-5"]);
  });

  test("pendingUntaggedWatchIds reads legacy Set entries as untagged", () => {
    (globalThis as Record<symbol, unknown>)[Symbol.for("dotpi.on-halt.watches")] = new Set([
      "halt-legacy-1",
      "halt-legacy-2",
    ]);
    expect(pendingUntaggedWatchIds()).toEqual(["halt-legacy-1", "halt-legacy-2"]);
    trackWatch("halt-new", "root-a");
    expect(pendingUntaggedWatchIds()).toEqual(["halt-legacy-1", "halt-legacy-2"]);
    expect(pendingWatchIdsForSession("root-a")).toEqual(["halt-new"]);
  });
