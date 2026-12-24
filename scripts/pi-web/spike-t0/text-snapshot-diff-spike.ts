#!/usr/bin/env bun
/**
 * Task 0 fix round 2 — pure text-snapshot diff probe.
 *
 * The terminal streaming design diffs `pane.read` / `pane.output_matched`
 * snapshots instead of trusting `revision` (which never moved). This probe
 * tests the diff rule itself, pure, with no wire involved:
 *
 *   rule (checked in this exact order):
 *     - prefix append: the snapshot STARTS WITH the accumulated text →
 *       append the remainder (the normal growth case);
 *     - strict-suffix truncation replacement: the snapshot is SHORTER than
 *       the accumulated text and is a STRICT SUFFIX of it (the buffer
 *       window moved off the front and nothing new arrived) → the
 *       accumulated text is REPLACED by the snapshot — checked BEFORE the
 *       overlap rule, because a strict suffix also satisfies the overlap
 *       test (longest k = snapshot length) and would otherwise wrongly
 *       produce `overlap-append` with unchanged text. Exact rule:
 *       accumulated.endsWith(snapshot) && snapshot.length < accumulated.length;
 *     - otherwise, longest suffix/prefix overlap append: the largest k
 *       whose snapshot HEAD equals the accumulated TAIL (the window slid
 *       forward) → append only the non-overlapping remainder;
 *     - non-overlap reset: neither holds (the pane was cleared / a new
 *       program took over) → reset the accumulator to the snapshot.
 *
 * This is the rule the daemon adapter must implement; it is NOT a claim that
 * general text diffing is verified — only these four cases are.
 */

type DiffOutcome = "append" | "overlap-append" | "truncated-replace" | "reset";

function diffSnapshot(accumulated: string, snapshot: string): { outcome: DiffOutcome; text: string } {
	if (snapshot === accumulated) return { outcome: "append", text: accumulated };
	if (snapshot.startsWith(accumulated)) return { outcome: "append", text: snapshot };
	if (accumulated.endsWith(snapshot) && snapshot.length < accumulated.length) {
		// truncation: the window slid off the FRONT and nothing new arrived — the
		// snapshot is a strict suffix of the accumulated text; it is the new truth.
		return { outcome: "truncated-replace", text: snapshot };
	}
	// overlap (window slide): the largest k whose snapshot HEAD equals the
	// accumulated TAIL — the snapshot window moved forward, re-showing the last
	// k characters; append only the non-overlapping remainder.
	const maxK = Math.min(accumulated.length, snapshot.length);
	for (let k = maxK; k > 0; k--) {
		if (accumulated.endsWith(snapshot.slice(0, k))) {
			return { outcome: "overlap-append", text: accumulated + snapshot.slice(k) };
		}
	}
	return { outcome: "reset", text: snapshot };
}

interface Case { name: string; accumulated: string; snapshot: string; expect: { outcome: DiffOutcome; text: string } }

const cases: Case[] = [
	{ name: "prefixAppend", accumulated: "PS C:\\repo> echo A\nA\n", snapshot: "PS C:\\repo> echo A\nA\nPS C:\\repo> echo B\nB\n",
		expect: { outcome: "append", text: "PS C:\\repo> echo A\nA\nPS C:\\repo> echo B\nB\n" } },
	{ name: "overlappingSnapshotWindowSlide", accumulated: "line1\nline2\nline3\nline4\n", snapshot: "line3\nline4\nline5\n",
		expect: { outcome: "overlap-append", text: "line1\nline2\nline3\nline4\nline5\n" } },
	{ name: "truncationFrontWindowMovedOff", accumulated: "line1\nline2\nline3\nline4\n", snapshot: "line2\nline3\nline4\n",
		expect: { outcome: "truncated-replace", text: "line2\nline3\nline4\n" } },
	{ name: "nonPrefixResetPaneCleared", accumulated: "PS C:\\repo> echo A\nA\n", snapshot: "PS C:\\other> _",
		expect: { outcome: "reset", text: "PS C:\\other> _" } },
	{ name: "identicalSnapshotIsIdempotent", accumulated: "same\n", snapshot: "same\n",
		expect: { outcome: "append", text: "same\n" } },
	{ name: "emptyAccumulatorTakesSnapshot", accumulated: "", snapshot: "first\n",
		expect: { outcome: "append", text: "first\n" } },
];

const results = cases.map((c) => {
	const got = diffSnapshot(c.accumulated, c.snapshot);
	const pass = got.outcome === c.expect.outcome && got.text === c.expect.text;
	return { name: c.name, pass, gotOutcome: got.outcome, gotText: got.text, expectedOutcome: c.expect.outcome };
});

// chained sequence: append → append → overlap-append → reset, each step fed the
// previous result. The expected outcomes are asserted and part of the exit status.
let acc = "";
const chain: Array<{ step: string; outcome: DiffOutcome; text: string }> = [];
const expectedChain: Array<{ step: string; outcome: DiffOutcome; text: string }> = [
	{ step: "a\n", outcome: "append", text: "a\n" },
	{ step: "a\nb\n", outcome: "append", text: "a\nb\n" },
	{ step: "b\nc\n", outcome: "overlap-append", text: "a\nb\nc\n" },
	{ step: "z\n", outcome: "reset", text: "z\n" },
];
for (const snap of ["a\n", "a\nb\n", "b\nc\n", "z\n"]) {
	const r = diffSnapshot(acc, snap);
	acc = r.text;
	chain.push({ step: snap, outcome: r.outcome, text: acc });
}
const chainPass = chain.length === expectedChain.length && chain.every((c, i) =>
	c.step === expectedChain[i].step && c.outcome === expectedChain[i].outcome && c.text === expectedChain[i].text);
const allPass = results.every((r) => r.pass) && chainPass;
console.log(JSON.stringify({ cases: results, allPass, chain, chainPass, expectedChain }, null, 2));
if (!allPass) process.exit(1);