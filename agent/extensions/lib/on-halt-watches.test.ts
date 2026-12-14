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
});