/**
 * The prune's routing pin (C2): a plain (host-less) row's presence is the LOCAL
 * tree's call — the default remote's stat is not evidence of absence for a
 * plain row — while a keyed row stats through its own host, and a keyed row
 * whose tunnel is unavailable is kept (no evidence of absence).
 *
 * Run from the repo root: `bun test agent/extensions/lib/snapshot-prune.test.ts`
 */
import { describe, expect, test } from "bun:test";

import { statMissing } from "../pi-better-edit/src/snapshot-store/index.js";
import { setRemoteOps } from "../pi-better-edit/src/remote-ops.js";

/** Paths the injected (remote) `ops.stat` finds. */
const remoteExists = new Set<string>();

const fakeOps = {
	stat: async (p: string) => {
		if (!remoteExists.has(p)) throw Object.assign(new Error(`not found: ${p}`), { code: "not_found" });
		return {};
	},
} as never;

describe("statMissing routing (C2)", () => {
	test("a plain row absent locally is pruned even with a remote ops injected", async () => {
		setRemoteOps(fakeOps);
		remoteExists.clear();
		remoteExists.add("/remote/only.txt"); // the default remote says present
		const missing = await statMissing([{ path: "/remote/only.txt" }]);
		expect(missing).toEqual(["/remote/only.txt"]);
	});

	test("a keyed row stats through its own host", async () => {
		setRemoteOps(fakeOps);
		remoteExists.clear();
		remoteExists.add("/srv/a/x.txt");
		const missing = await statMissing([{ path: "dev::/srv/a/x.txt" }]);
		expect(missing).toEqual([]);
	});

	test("a keyed row whose tunnel is unavailable is kept, not pruned", async () => {
		setRemoteOps(undefined); // opsFor throws: no tunnel ready
		const missing = await statMissing([{ path: "dev::/srv/a/x.txt" }]);
		expect(missing).toEqual([]);
	});
});