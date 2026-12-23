/**
 * Windows pause-marker atomic replacement: the subprocess-isolated probe.
 *
 * `writeEnforcementPaused` replaces the marker with temp + rename. On Windows
 * a rename over an existing destination fails with EPERM, so the second write
 * of a run (an updated error, an appended rule, a trim) must remove the old
 * marker and retry once — while a rename failure that is not EPERM (say
 * EACCES) must not be retried: the old marker survives and the temp file is
 * cleaned.
 *
 * The probe runs in its own Bun process because it mocks `node:fs`: a
 * `mock.module` in this test process would leak the Windows-like rename into
 * every other test in the file. The probe captures the real fs before mocking,
 * installs a renameSync that throws EPERM when the destination exists (the
 * Windows behaviour), dynamically imports `rundir.ts`, and checks the three
 * outcomes above. The parent spawns it with `process.execPath` and asserts a
 * clean exit.
 *
 * Run from the repo root: `bun test agent/extensions/subagent-herdr/rundir-win-rename.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const rundirTs = path.join(here, "rundir.ts");

/**
 * The probe source. It receives `[runDir, rundirTsPath]` as argv and prints
 * `PROBE-OK` on success; any failed check throws, so the exit code says it.
 * No template literals inside, so the parent can hold it as one template.
 */
const PROBE_SOURCE = `
import { mock } from "bun:test";
import * as realFs from "node:fs";

const [runDir, rundirPath] = process.argv.slice(2);

// Capture the real functions BEFORE mocking: the namespace object is live, so
// after mock.module its bindings point back at the mock (recursion otherwise).
const real = {
	existsSync: realFs.existsSync,
	lstatSync: realFs.lstatSync,
	readFileSync: realFs.readFileSync,
	readdirSync: realFs.readdirSync,
	renameSync: realFs.renameSync,
	rmSync: realFs.rmSync,
	writeFileSync: realFs.writeFileSync,
};

// The failure mode the mocked rename reports while a destination exists.
let failMode = "EPERM";

const renameSync = (from, to) => {
	if (real.existsSync(to)) {
		throw Object.assign(
			new Error(failMode + ": operation not permitted, rename '" + from + "' -> '" + to + "'"),
			{ code: failMode },
		);
	}
	real.renameSync(from, to);
};

// rundir.ts must see the Windows-like rename; the probe keeps using the real
// fs for its own assertions.
mock.module("node:fs", () => ({ ...real, renameSync }));

const rundir = await import(rundirPath);

const entry = (ruleId, error) => ({
	ruleId,
	scope: "global",
	rulePath: "/rules/" + ruleId + ".ts",
	error,
	toolName: "bash",
	pausedAt: 1_700_000_000_000,
});

const readPaused = () => rundir.readEnforcementPaused(runDir).paused;
const temps = () => real.readdirSync(runDir).filter((n) => n.endsWith(".tmp"));
// 1. The first pause write lands (the destination does not exist yet).
rundir.writeEnforcementPaused(runDir, { paused: [entry("rule-a", "boom")] });
const first = readPaused();
if (first.length !== 1 || first[0].ruleId !== "rule-a" || first[0].error !== "boom") {
	throw new Error("first pause write did not land: " + JSON.stringify(first));
}

// 2. The second write over the existing marker succeeds after the EPERM
// retry, and reads back the updated entry.
rundir.writeEnforcementPaused(runDir, { paused: [entry("rule-b", "boom-2")] });
const second = readPaused();
if (second.length !== 1 || second[0].ruleId !== "rule-b" || second[0].error !== "boom-2") {
	throw new Error("second write over an existing marker did not replace it: " + JSON.stringify(second));
}
if (temps().length !== 0) throw new Error("temp files left behind: " + temps().join(","));

// 3. An EACCES rename failure is not retried: the old marker is preserved
// and the temp file is cleaned.
failMode = "EACCES";
let threw = false;
try {
	rundir.writeEnforcementPaused(runDir, { paused: [entry("rule-c", "boom-3")] });
} catch {
	threw = true;
}
if (!threw) throw new Error("EACCES rename failure was swallowed");
const kept = readPaused();
if (kept.length !== 1 || kept[0].ruleId !== "rule-b") {
	throw new Error("old marker not preserved after EACCES: " + JSON.stringify(kept));
}
if (temps().length !== 0) throw new Error("temp file not cleaned after EACCES: " + temps().join(","));

console.log("PROBE-OK");
`;

interface ProbeResult {
	readonly status: number | null;
	readonly output: string;
}

function runProbe(): ProbeResult {
	const dir = mkdtempSync(path.join(tmpdir(), "rundir-win-rename-"));
	const probe = path.join(dir, "probe.ts");
	const runDir = path.join(dir, "run");
	mkdirSync(runDir);
	writeFileSync(probe, PROBE_SOURCE, "utf-8");
	try {
		const res = spawnSync(process.execPath, [probe, runDir, rundirTs], { encoding: "utf-8" });
		return { status: res.status, output: `${res.stdout ?? ""}${res.stderr ?? ""}` };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("Windows pause-marker rename (subprocess-isolated probe)", () => {
	test("EPERM over an existing marker retries once; EACCES is not retried", () => {
		const { status, output } = runProbe();
		expect(output).toContain("PROBE-OK");
		expect(status).toBe(0);
	});
});