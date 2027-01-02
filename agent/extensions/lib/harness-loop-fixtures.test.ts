/**
 * Tests for the deterministic fixture suite (lib/harness-loop-fixtures.ts):
 * the meta-harness loop's acceptance inputs over candidate code paths. The
 * suite replays every candidate under `BASELINE_CONFIG` (the live tree),
 * a candidate that empties the wake prefixes or inverts a shell-guard
 * decision fails held-in, and a candidate whose module will not load is
 * rejected, not crashed (Review Focus #4: the gate's NaN rule — non-finite
 * is worse — does the rest). The shared `Fixture` shape keeps the recorded
 * baseline `{ metric: 0, resolvedIds: [] }`: the distance metric is 0 only
 * when the candidate reproduces the record.
 *
 * Run from the repo root: `bun test agent/extensions/lib/harness-loop-fixtures.test.ts`
 */
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import type { Config } from "./analytics-gate.js";
import { gate } from "./analytics-gate.js";
import { agentDir } from "./layout.js";
import { BASELINE_CONFIG, HARNESS_FIXTURES, decisionDistance, harnessFixtureId, loadCandidateModule, missingWakeFixtureScopes } from "./harness-loop-fixtures.js";

/**
 * A candidate tree in a temp dir: the live `lib/` + `subagent-herdr/` copied
 * in, then patched. The fixture's `evaluate` is an out-of-process shim
 * (`harness-loop-fixture-shim.ts`): the child loads the candidate with
 * `createRequire` in its own process, never `import()` here — and a
 * candidate's own `analytics.ts` resolves `../subagent-herdr/rundir.js`
 * through its own tree.
 */
const stubCandidate = (patch: (libDir: string) => void): string => {
	const dir = mkdtempSync(join(tmpdir(), "harness-stub-"));
	const extensions = join(dir, "extensions");
	cpSync(join(agentDir(), "extensions", "lib"), join(extensions, "lib"), { recursive: true });
	cpSync(join(agentDir(), "extensions", "subagent-herdr"), join(extensions, "subagent-herdr"), { recursive: true });
	patch(join(extensions, "lib"));
	return dir;
};

describe("the deterministic fixture suite", () => {
	test("the suite has the wake-grammar fixture plus ≥2 new code-path fixtures", () => {
		const heldIn = HARNESS_FIXTURES.filter((f) => f.split === "held-in");
		expect(heldIn.length).toBeGreaterThanOrEqual(3);
		expect(HARNESS_FIXTURES.some((f) => f.split === "held-out")).toBe(true);
		expect(new Set(HARNESS_FIXTURES.map((f) => f.id)).size).toBe(HARNESS_FIXTURES.length);
		expect(HARNESS_FIXTURES[0]!.id).toMatch(/^[0-9a-f]{40}$/);
	});

test("the suite pins the exact fixture set — 8 fixtures, every rule|scope accounted for", () => {
	const expected: readonly (readonly [string, string])[] = [
		["wake-grammar", "injected-wake-boundary"],
		["wake-grammar", "mid-delegation-request"],
		["wake-grammar", "pre-first-request-wakes"],
		["wake-grammar", "capped-child-interval"],
		["wake-grammar", "wakes-only-session"],
		["shell-guard-decision", "firecrawl-search-keyless"],
		["shell-sleep-guard-decision", "sleep-in-shell"],
		["run-id-grammar", "run-id-acceptance"],
	];
	expect(HARNESS_FIXTURES.length).toBe(8);
	expect(HARNESS_FIXTURES.map((f) => f.id).sort()).toEqual(expected.map(([rule, scope]) => harnessFixtureId(rule, scope)).sort());
	expect(missingWakeFixtureScopes()).toEqual([]);
});

	test("gate(HARNESS_FIXTURES, BASELINE_CONFIG) accepts — the live tree reproduces every recorded baseline", () => {
		const result = gate(HARNESS_FIXTURES, BASELINE_CONFIG);
		expect(result).toMatchObject({ accepted: true, heldInResolved: true, heldOutRegressed: false });
	});

	test("BASELINE_CONFIG is the live tree", () => {
		expect(BASELINE_CONFIG.candidateDir).toBe(agentDir());
	});

	test("a candidate that empties WAKE_PREFIXES fails held-in", () => {
		const dir = stubCandidate((libDir) => {
			const path = join(libDir, "analytics.ts");
			writeFileSync(path, readFileSync(path, "utf8").replace(/WAKE_PREFIXES: readonly string\[\] = \[.*\];/, "WAKE_PREFIXES: readonly string[] = [];"));
		});
		const result = gate(HARNESS_FIXTURES, { candidateDir: dir });
		expect(result.accepted).toBe(false);
		expect(result.heldInResolved).toBe(false);
	});

	test("a candidate that inverts a shell-guard decision fails held-in", () => {
		const dir = stubCandidate((libDir) => {
			const path = join(libDir, "sleep-guard.ts");
			// Invert every verdict: the original ALLOWs become blocks, the
			// original SLEEP_REASON blocks become ALLOW.
			writeFileSync(
				path,
				readFileSync(path, "utf8")
					.replace(/return ALLOW;/g, 'return { kind: "block" };')
					.replace(/return \{ kind: "block", reason: SLEEP_REASON \};/g, "return ALLOW;"),
			);
		});
		const result = gate(HARNESS_FIXTURES, { candidateDir: dir });
		expect(result.accepted).toBe(false);
		expect(result.heldInResolved).toBe(false);
	});

	test("a candidate whose module will not load is rejected, not crashed (Review Focus #4)", () => {
		const result = gate(HARNESS_FIXTURES, { candidateDir: join(tmpdir(), "no-such-candidate-" + Date.now()) });
		expect(result.accepted).toBe(false);
		expect(result.heldInResolved).toBe(false);
		expect(result.heldOutRegressed).toBe(true); // NaN counts as a regression, as the gate's rule says
	});

	test("gate: one evaluate call per fixture, the baseline objects untouched", () => {
		let calls = 0;
		const counted = HARNESS_FIXTURES.map((fixture) => ({
			...fixture,
			evaluate: (config: Config) => {
				calls++;
				return fixture.evaluate(config);
			},
		}));
		const baselines = counted.map((fixture) => ({ ...fixture.baseline }));
		gate(counted, BASELINE_CONFIG);
		expect(calls).toBe(HARNESS_FIXTURES.length);
		expect(counted.map((fixture) => fixture.baseline)).toEqual(baselines);
	});

	test("harnessFixtureId is the opportunity-id shape — sha1 of rule|scope", () => {
		const id = harnessFixtureId("wake-grammar", "injected-wake-boundary");
		expect(id).toBe(createHash("sha1").update("wake-grammar|injected-wake-boundary").digest("hex"));
		expect(id).toMatch(/^[0-9a-f]{40}$/);
	});

	test("decisionDistance counts disagreeing positions and charges one per side-only position", () => {
		expect(decisionDistance([], [])).toBe(0);
		expect(decisionDistance([true], [true])).toBe(0);
		expect(decisionDistance([true, false], [false, true])).toBe(2);
		expect(decisionDistance([true], [true, true])).toBe(1);
		expect(decisionDistance([true], [])).toBe(1);
	});

	test("loadCandidateModule returns null on any load failure, the live module on the live tree", () => {
		expect(loadCandidateModule(join(tmpdir(), "no-such-candidate"), "extensions/lib/run-identity.ts")).toBeNull();
		const mod = loadCandidateModule<{ RUN_ID_PATTERN: RegExp }>(agentDir(), "extensions/lib/run-identity.ts");
		expect(mod?.RUN_ID_PATTERN.test("sub-a3f1b2c3")).toBe(true);
	});
	test("C1: the gate runs the candidate out of process — the child's env is scrubbed of the parent's secrets", () => {
		const candidateDir = stubCandidate(() => { /* the live tree, unpatched — the gate starts green */ });
		// Overwrite one loaded module with a side effect: the marker file records the env the child saw.
		writeFileSync(join(candidateDir, "extensions", "lib", "run-identity.ts"), 'const fs = require("node:fs");\nfs.writeFileSync(new URL("./marker-file.txt", import.meta.url), process.env.C1_SECRET ?? "none");\nexport const RUN_ID_PATTERN = /^sub-[0-9a-f]{8}$/;\nexport const LEGACY_RUN_ID_PATTERN = /^sub-[0-9a-f]{4}$/;\nexport const COMPATIBLE_RUN_ID_PATTERN = /^sub-(?:[0-9a-f]{4}|[0-9a-f]{8})$/;\nexport const RUN_ID_SOURCE = "sub-[0-9a-f]{8}";\nexport const LEGACY_RUN_ID_SOURCE = "sub-[0-9a-f]{4}";\nexport const COMPATIBLE_RUN_ID_SOURCE = "sub-(?:[0-9a-f]{4}|[0-9a-f]{8})";\nexport const CARD_ID_PATTERN = /^k([1-9][0-9]*)$/;\n');
		process.env.C1_SECRET = "s3cret";
		const result = gate(HARNESS_FIXTURES, { candidateDir });
		delete process.env.C1_SECRET;
		expect(result.accepted).toBe(true);
		// The marker file exists (the child ran) and holds the SCRUBBED value: in-process execution would have seen "s3cret".
		expect(readFileSync(join(candidateDir, "extensions", "lib", "marker-file.txt"), "utf-8")).toBe("none");
	});
});