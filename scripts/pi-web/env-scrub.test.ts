/**
 * Tests for scripts/pi-web/env-scrub.ts — D8's startup scrub.
 *
 * The keep/strip sets are pinned as tables (the plan's verify line), and the
 * two load-bearing properties are asserted structurally:
 *
 *   - `HERDR_SOCKET_PATH` survives the `HERDR_*` rule — KEEP precedence is the
 *     whole design of the module, and losing it strangles the socket arm on the
 *     launcher's spawn path (the only path that HAS the env var);
 *   - `stripped` is log-safe **by construction**: names only, never values, so
 *     "no secret logging" is a type-level fact, not a convention.
 *
 * Run from the repo root: `bun test scripts/pi-web/env-scrub.test.ts`
 */
import { describe, expect, test } from "bun:test";

import {
	KEEP_ENV,
	STRIP_EXACT,
	scrubDaemonEnv,
	shouldStrip,
} from "./env-scrub.js";

/** A pane-spawned daemon's environment: everything D8 says to strip, plus the floor. */
const PANE_ENV: Record<string, string> = {
	// endpoint (keep)
	HERDR_SOCKET_PATH: "herdr-ctl-9f3a",
	// pane-scoped identity (strip)
	HERDR_PANE_ID: "w5:p65",
	HERDR_TAB_ID: "w5:t57",
	HERDR_WORKSPACE_ID: "w5",
	// provider keys + session wiring (strip)
	LITELLM_API_KEY: "sk-lit-0123456789abcdef",
	LITELLM_BASE_URL: "http://litellm.lan:4000",
	GITHUB_TOKEN: "ghp_0123456789abcdef",
	FIRECRAWL_API_URL: "http://firecrawl.lan:3000",
	FIRECRAWL_API_KEY: "fc-0123456789",
	ANTHROPIC_API_KEY: "sk-ant-0123456789",
	OPENAI_API_KEY: "sk-proj-0123456789",
	// subagent wiring (strip, prefix rule)
	PI_SUBAGENT_RUN_ID: "sub-a3f1",
	PI_SUBAGENT_LINEAGE: "orchestrator>worker",
	PI_KANBAN_CARD: "k3",
	PI_CODING_AGENT_DIR: "C:\\Users\\diept\\.pi\\agent",
	// run-time floor (keep)
	PATH: "C:\\Windows\\system32",
	HOME: "C:\\Users\\diept",
	USERPROFILE: "C:\\Users\\diept",
	APPDATA: "C:\\Users\\diept\\AppData\\Roaming",
	TEMP: "C:\\Users\\diept\\AppData\\Local\\Temp",
	TMP: "C:\\Users\\diept\\AppData\\Local\\Temp",
	SystemRoot: "C:\\Windows",
	// unrelated noise (keep — the scrub is a deny-list, not an allow-list)
	TERM_PROGRAM: "herdr",
};

describe("scrubDaemonEnv — the tables", () => {
	test("every pane-identity var is stripped, the endpoint is kept", () => {
		const { kept, stripped } = scrubDaemonEnv(PANE_ENV);
		expect(stripped).toContain("HERDR_PANE_ID");
		for (const name of ["HERDR_TAB_ID", "HERDR_WORKSPACE_ID"]) expect(stripped).toContain(name);
		expect(kept.HERDR_SOCKET_PATH).toBe("herdr-ctl-9f3a");
	});

	test("every provider key from D8's floor is stripped", () => {
		const { kept, stripped } = scrubDaemonEnv(PANE_ENV);
		for (const name of [
			"LITELLM_API_KEY",
			"LITELLM_BASE_URL",
			"GITHUB_TOKEN",
			"FIRECRAWL_API_URL",
			"ANTHROPIC_API_KEY",
			"OPENAI_API_KEY",
			"FIRECRAWL_API_KEY",
		]) {
			expect(stripped, `${name} must be stripped`).toContain(name);
			expect(name in kept).toBe(false);
		}
	});

	test("every PI_* var is stripped by prefix, including ones the table does not name", () => {
		const { stripped } = scrubDaemonEnv({ ...PANE_ENV, PI_SOMETHING_FUTURE: "x" });
		for (const name of ["PI_SUBAGENT_RUN_ID", "PI_SUBAGENT_LINEAGE", "PI_KANBAN_CARD", "PI_CODING_AGENT_DIR", "PI_SOMETHING_FUTURE"]) {
			expect(stripped, name).toContain(name);
		}
	});

	test("the run-time floor survives: endpoint, PATH, home, appdata, temp", () => {
		const { kept } = scrubDaemonEnv(PANE_ENV);
		for (const name of ["HERDR_SOCKET_PATH", "PATH", "HOME", "USERPROFILE", "APPDATA", "TEMP", "TMP", "SystemRoot"]) {
			expect(name in kept, `${name} must survive`).toBe(true);
		}
	});

	test("KEEP_ENV × STRIP_EXACT cannot disagree: no kept name is strip-listed", () => {
		// HERDR_SOCKET_PATH is a HERDR_* var and MUST be in KEEP_ENV — this test is
		// the precedence rule, stated as a set property.
		expect(KEEP_ENV).toContain("HERDR_SOCKET_PATH");
		const keptSet = new Set(KEEP_ENV.map((k) => k.toUpperCase()));
		for (const name of STRIP_EXACT) expect(keptSet.has(name), `KEEP_ENV and STRIP_EXACT both name ${name}`).toBe(false);
	});

	test("the daemon's debug knob survives the scrub that precedes its first log line", () => {
		// The `PI_` strip rule exists for pi's wiring. `PI_WEB_DEBUG` is pi-web's
		// own switch, and `main()` scrubs BEFORE logging, so without a KEEP entry
		// the daemon's stderr mirror could never be switched on (measured: it
		// wasn't, with PI_WEB_DEBUG=1 in the parent's env).
		expect(shouldStrip("PI_WEB_DEBUG")).toBe(false);
		const scrubbed = scrubDaemonEnv({ PI_WEB_DEBUG: "1", PI_SUBAGENT_RUN_ID: "r1", PI_CODING_AGENT_DIR: "/x" });
		expect(scrubbed.kept.PI_WEB_DEBUG).toBe("1");
		expect(scrubbed.kept.PI_SUBAGENT_RUN_ID).toBeUndefined();
		expect(scrubbed.kept.PI_CODING_AGENT_DIR).toBeUndefined();
	});

	test("shouldStrip is the single decision: KEEP wins over every prefix rule", () => {
		expect(shouldStrip("HERDR_SOCKET_PATH")).toBe(false);
		expect(shouldStrip("HERDR_PANE_ID")).toBe(true);
		expect(shouldStrip("HERDR_CLIENT_IDENTITY")).toBe(true); // generalised HERDR_*
		expect(shouldStrip("PI_ANYTHING")).toBe(true);
		expect(shouldStrip("PATH")).toBe(false);
		expect(shouldStrip("TERM_PROGRAM")).toBe(false);
		// Prefix rules strip prefixes, not neighbours: a key merely CONTAINING the
		// prefix is nobody's business.
		expect(shouldStrip("MY_PI_TOOL")).toBe(false);
		expect(shouldStrip("NOHARDHERDR_")).toBe(false);
	});
});

describe("scrubDaemonEnv — the log-safety property", () => {
	test("stripped carries NAMES, and no value of a stripped key appears anywhere in it", () => {
		const { stripped } = scrubDaemonEnv(PANE_ENV);
		const serialised = JSON.stringify(stripped);
		expect(serialised).not.toContain("sk-");
		expect(serialised).not.toContain("ghp_");
		expect(serialised).not.toContain("fc-0");
		expect(serialised).not.toContain("w5:p65");
		for (const [key, value] of Object.entries(PANE_ENV)) {
			if (stripped.includes(key)) expect(serialised).not.toContain(value);
		}
	});

	test("the scrubbed kept-env carries no secret substring anywhere", () => {
		const { kept } = scrubDaemonEnv(PANE_ENV);
		const serialised = JSON.stringify(kept);
		expect(serialised).not.toContain("sk-");
		expect(serialised).not.toContain("ghp_");
		expect(serialised).not.toContain("w5:p65");
	});

	test("every input key lands in exactly one output, and stripped is sorted", () => {
		const { kept, stripped } = scrubDaemonEnv(PANE_ENV);
		for (const key of Object.keys(PANE_ENV)) {
			expect(key in kept === stripped.includes(key)).toBe(false); // exclusive
			expect(key in kept || stripped.includes(key)).toBe(true); // and total
		}
		expect(stripped).toEqual([...stripped].sort((a, b) => a.localeCompare(b)));
	});

	test("undefined-valued keys are absent keys, not empty values", () => {
		const { kept, stripped } = scrubDaemonEnv({ PATH: "x", GITHUB_TOKEN: undefined, LITELLM_API_KEY: undefined });
		expect(kept).toEqual({ PATH: "x" });
		expect(stripped).toEqual([]);
	});

	test("an empty env scrubs to an empty result, not a throw", () => {
		expect(scrubDaemonEnv({})).toEqual({ kept: {}, stripped: [] });
	});
});
