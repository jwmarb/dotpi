/**
 * The environment axis grammar (plan step 1): `local` — the machine pi runs
 * on, the unconditional default (decision 1: NO settings key) — or a named
 * host from `remoteAgent`. Pure module state, no pi package: the slot, the
 * PI_REMOTE_ENV inheritance, the name resolver, and the three display
 * renderers (the `[env …]` label, the prompt headline/section, the status
 * token).
 *
 * Run from the repo root: `bun test agent/extensions/lib/remote-env.test.ts`
 */
import { afterEach, describe, expect, test } from "bun:test";

import {
	LOCAL_ENV,
	currentEnv,
	currentEnvHost,
	envFromConfig,
	envHeadline,
	envLabel,
	envPromptSection,
	initEnv,
	publishEnvVar,
	resetEnvForTesting,
	resolveEnvName,
	setEnv,
	statusEnvToken,
} from "./remote-env.js";

/** The config shape the display renderers read (RemoteConfig satisfies it). */
const CFG = {
	default: "dev",
	hosts: {
		dev: { name: "dev", target: "u@dev" },
		prod: { name: "prod", target: "u@prod" },
	},
	seedCwds: { dev: "/srv/seed" },
	localCwd: "/work/repo",
};

afterEach(() => {
	resetEnvForTesting();
	delete process.env.PI_REMOTE_ENV;
});

describe("the slot and its init", () => {
	test("LOCAL_ENV is \"local\" and currentEnvHost() is undefined for it", () => {
		expect(LOCAL_ENV).toBe("local");
		resetEnvForTesting();
		expect(currentEnvHost()).toBeUndefined();
	});

	test("an uninitialized process reads local: decision 1 — no key, no remote default", () => {
		delete process.env.PI_REMOTE_ENV;
		resetEnvForTesting();
		expect(currentEnv()).toBe(LOCAL_ENV);
		expect(currentEnvHost()).toBeUndefined();
	});

	test("PI_REMOTE_ENV names the initial environment when it names a KNOWN host (the subagent inheritance)", () => {
		process.env.PI_REMOTE_ENV = "prod";
		resetEnvForTesting();
		expect(currentEnv()).toBe("prod");
		expect(currentEnvHost()).toBe("prod");
	});

	test("a PI_REMOTE_ENV that names no configured host cannot seed: initEnv validates it away", () => {
		// The lazy read alone is unvalidated (no host set is known yet) — a phantom
		// name is loud downstream, never silently local; the VALIDATION pass is
		// initEnv, which a name outside the config cannot pass.
		process.env.PI_REMOTE_ENV = "bogus";
		expect(envFromConfig(CFG, ["dev", "prod"])).toBe(LOCAL_ENV);
		expect(initEnv(CFG)).toBe(LOCAL_ENV);
		expect(currentEnvHost()).toBeUndefined();
	});
	test("envFromConfig: the var when it names a known host, local otherwise; unconfigured is always local", () => {
		process.env.PI_REMOTE_ENV = "dev";
		expect(envFromConfig(CFG, ["dev", "prod"])).toBe("dev");
		expect(envFromConfig(CFG, ["prod"])).toBe(LOCAL_ENV);
		expect(envFromConfig(undefined, [])).toBe(LOCAL_ENV);
		delete process.env.PI_REMOTE_ENV;
		expect(envFromConfig(CFG, ["dev", "prod"])).toBe(LOCAL_ENV);
	});

	test("initEnv seeds the slot from the config (validated), currentEnv/currentEnvHost read it", () => {
		process.env.PI_REMOTE_ENV = "prod";
		expect(initEnv(CFG)).toBe("prod");
		expect(currentEnv()).toBe("prod");
		expect(currentEnvHost()).toBe("prod");
		// The validation pass: an env var naming no configured host cannot seed.
		process.env.PI_REMOTE_ENV = "staging";
		expect(initEnv(CFG)).toBe(LOCAL_ENV);
		expect(currentEnvHost()).toBeUndefined();
		// Unconfigured: local, whatever the var says.
		expect(initEnv(undefined)).toBe(LOCAL_ENV);
	});
	test("setEnv moves the slot; only local has an undefined currentEnvHost()", () => {
		setEnv("dev");
		expect(currentEnv()).toBe("dev");
		expect(currentEnvHost()).toBe("dev");
		setEnv(LOCAL_ENV);
		expect(currentEnv()).toBe(LOCAL_ENV);
		expect(currentEnvHost()).toBeUndefined();
	});

	test("publishEnvVar writes PI_REMOTE_ENV from the slot (the descendant channel)", () => {
		delete process.env.PI_REMOTE_ENV;
		setEnv("dev");
		publishEnvVar();
		expect(process.env.PI_REMOTE_ENV).toBe("dev");
		setEnv(LOCAL_ENV);
		publishEnvVar();
		expect(process.env.PI_REMOTE_ENV).toBe("local");
	});

	test("resetEnvForTesting returns the process to the uninitialized local default", () => {
		process.env.PI_REMOTE_ENV = "prod";
		resetEnvForTesting();
		delete process.env.PI_REMOTE_ENV;
		resetEnvForTesting();
		expect(currentEnv()).toBe(LOCAL_ENV);
	});
});

describe("the name resolver", () => {
	test("local and every configured host resolve; anything else errors naming local + the hosts", () => {
		expect(resolveEnvName("local", ["dev", "prod"])).toEqual({ env: LOCAL_ENV });
		expect(resolveEnvName("prod", ["dev", "prod"])).toEqual({ env: "prod" });
		const bad = resolveEnvName("staging", ["dev", "prod"]);
		expect("error" in bad).toBe(true);
		if ("error" in bad) {
			expect(bad.error).toContain("staging");
			expect(bad.error).toContain("local, dev, prod");
		}
	});
});

describe("the display text", () => {
	test("envLabel: local carries the local cwd; a host carries target:live-cwd, the seed as fallback", () => {
		expect(envLabel(CFG, LOCAL_ENV, {})).toBe("local /work/repo");
		expect(envLabel(CFG, "dev", { dev: "/srv/live" })).toBe("dev u@dev:/srv/live");
		// No live cwd: the legacy seed. No seed either: the bare target.
		expect(envLabel(CFG, "dev", {})).toBe("dev u@dev:/srv/seed");
		expect(envLabel(CFG, "prod", {})).toBe("prod u@prod");
	});

	test("envHeadline: LOCAL machine (…) / REMOTE name (target:cwd), a notice riding the line (W3)", () => {
		expect(envHeadline(CFG, LOCAL_ENV, {})).toBe("Current environment: LOCAL machine (/work/repo)");
		expect(envHeadline(CFG, "dev", { dev: "/srv/a" })).toBe("Current environment: REMOTE dev (u@dev:/srv/a)");
		expect(envHeadline(CFG, "dev", {}, { dev: "cwd replay refused (/srv/gone)" })).toBe(
			"Current environment: REMOTE dev (u@dev:/srv/seed) — cwd replay refused (/srv/gone)",
		);
		// No cwd at all: the bare target, never a fabricated path.
		expect(envHeadline(CFG, "prod", {})).toBe("Current environment: REMOTE prod (u@prod)");
	});

	test("envPromptSection leads with the headline, states what runs there, the override, the movers, and the hosts", () => {
		const local = envPromptSection(CFG, LOCAL_ENV, {});
		expect(local.startsWith("Current environment: LOCAL machine (/work/repo)")).toBe(true);
		expect(local).toContain("run on this machine");
		expect(local).toContain("bash, write, grep, find, ls, read");
		expect(local).toContain("`host=`");
		expect(local).toContain("never moves the environment");
		expect(local).toContain("`set_environment`");
		expect(local).toContain("/remote-env");
		expect(local).toContain("/remote-env user@host [path]");
		expect(local).toContain("defaults to the remote user's home");
		expect(local).not.toContain("/path/to/dir");
		expect(local).toContain("- dev u@dev");
		expect(local).toContain("- prod u@prod");
		// The current environment is marked; the primary is not when it is not the environment.
		expect(envPromptSection(CFG, "dev", { dev: "/srv/a" })).toContain("- dev u@dev:/srv/a (current)");
		expect(envPromptSection(CFG, "dev", { dev: "/srv/a" })).toContain("- prod u@prod");
		expect(envPromptSection(CFG, LOCAL_ENV, {})).not.toContain("(current)");
		// The remote variant names what routes there and the local exception.
		const remote = envPromptSection(CFG, "dev", { dev: "/srv/a" });
		expect(remote.startsWith("Current environment: REMOTE dev (u@dev:/srv/a)")).toBe(true);
		expect(remote).toContain("route to dev");
		expect(remote).toContain("bash, write, grep, find, ls, read");
	});

	test("statusEnvToken: the status line's prefix, one per environment", () => {
		expect(statusEnvToken(LOCAL_ENV)).toBe("env: local");
		expect(statusEnvToken("dev")).toBe("env: dev");
	});
});