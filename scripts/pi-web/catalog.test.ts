/**
 * Tests for scripts/pi-web/catalog.ts — the LiteLLM model catalog.
 *
 * The adapter fetches `/model_group/info` and `/model/info` through injected
 * effects and whitelists `buildModels` output into browser-safe items:
 * no provider config, no credentials, no `thinkingLevelMap`, no `apiKey`.
 * A missing config or a failed/null fetch is `{items: [], error:
 * "catalog-unavailable"}` — never a leak, never a throw.
 *
 * Run from the repo root: `bun test scripts/pi-web/catalog.test.ts`
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readModelCatalog, readLiteLLMConfig, type CatalogEffects } from "./catalog.js";

const SECRET = "sk-test-secret-1234";
const BASE_URL = "http://litellm.local:4000/v1";

/** A `buildModels` stand-in that returns records carrying extra, non-whitelisted fields. */
function fakeBuildModels(): CatalogEffects["buildModels"] {
	return ((groupInfo: unknown, modelInfo: unknown) => {
		expect(groupInfo).toEqual({ data: [{ model_group: "qwen/x" }] });
		expect(modelInfo).toEqual({ data: [] });
		return [
			{
				id: "qwen/x",
				name: "qwen/x",
				reasoning: true,
				thinkingLevelMap: { off: "none", xhigh: "xhigh" },
				input: ["text", "image"],
				cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
				contextWindow: 262_144,
				maxTokens: 32_768,
				servedBy: "litellm-host",
				apiKey: SECRET,
				baseUrl: BASE_URL,
				providers: ["qwen"],
			},
			{
				id: "m/2",
				name: "m/2",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
			},
		] as never;
	}) as CatalogEffects["buildModels"];
}

function effects(overrides: Partial<CatalogEffects> = {}): CatalogEffects {
	return {
		config: () => ({ baseUrl: BASE_URL, apiKey: SECRET }),
		fetchJson: async (url: string) => (url.endsWith("/model_group/info") ? { data: [{ model_group: "qwen/x" }] } : { data: [] }),
		buildModels: fakeBuildModels(),
		...overrides,
	};
}

describe("readModelCatalog", () => {
	test("fixture proxy responses produce whitelisted model items only", async () => {
		const calls: Array<[string, string]> = [];
		const res = await readModelCatalog(
			effects({
				fetchJson: async (url, apiKey) => {
					calls.push([url, apiKey]);
					return url.endsWith("/model_group/info") ? { data: [{ model_group: "qwen/x" }] } : { data: [] };
				},
			}),
		);
		expect(res).toEqual({
			items: [
				{
					id: "qwen/x",
					name: "qwen/x",
					reasoning: true,
					input: ["text", "image"],
					cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
					contextWindow: 262_144,
					maxTokens: 32_768,
					servedBy: "litellm-host",
				},
				{
					id: "m/2",
					name: "m/2",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128_000,
				},
			],
		});
		// Both endpoints, `/v1` stripped, key passed through the effect only.
		expect(calls).toEqual([
			["http://litellm.local:4000/model_group/info", SECRET],
			["http://litellm.local:4000/model/info", SECRET],
		]);
	});

	test("the response JSON contains no credentials, config names, or header material", async () => {
		const res = await readModelCatalog(effects());
		const json = JSON.stringify(res);
		for (const forbidden of ["apiKey", "apiKey:", "LITELLM_API_KEY", "LITELLM_BASE_URL", "Authorization", SECRET, BASE_URL, "litellm.local", "thinkingLevelMap", "providers"]) {
			expect(json).not.toContain(forbidden);
		}
	});

	test("a null fetch returns catalog-unavailable without leaking", async () => {
		const res = await readModelCatalog(effects({ fetchJson: async () => null }));
		expect(res).toEqual({ items: [], error: "catalog-unavailable" });
		expect(JSON.stringify(res)).not.toContain(SECRET);
	});

	test("a rejected fetch returns catalog-unavailable without leaking the error", async () => {
		const res = await readModelCatalog(
			effects({
				fetchJson: async () => {
					throw new Error(`401 Bearer ${SECRET} for ${BASE_URL}`);
				},
			}),
		);
		expect(res).toEqual({ items: [], error: "catalog-unavailable" });
		expect(JSON.stringify(res)).not.toContain(SECRET);
		expect(JSON.stringify(res)).not.toContain(BASE_URL);
	});

	test("a missing config returns catalog-unavailable and never fetches", async () => {
		let fetches = 0;
		const res = await readModelCatalog(
			effects({
				config: () => undefined,
				fetchJson: async () => {
					fetches++;
					return {};
				},
			}),
		);
		expect(res).toEqual({ items: [], error: "catalog-unavailable" });
		expect(fetches).toBe(0);
	});
});

describe("readLiteLLMConfig — dotenv parser, in-memory only", () => {
	test("reads LITELLM_* from .env via parseEnv without mutating process.env", async () => {
		const saved = process.env.PI_CODING_AGENT_DIR;
		const savedKey = process.env.LITELLM_API_KEY;
		const savedUrl = process.env.LITELLM_BASE_URL;
		const dir = mkdtempSync(join(tmpdir(), "pi-web-catalog-"));
		try {
			writeFileSync(join(dir, ".env"), `LITELLM_API_KEY=${SECRET}\nLITELLM_BASE_URL=${BASE_URL}\n`);
			process.env.PI_CODING_AGENT_DIR = dir;
			delete process.env.LITELLM_API_KEY;
			delete process.env.LITELLM_BASE_URL;
			expect(readLiteLLMConfig()).toEqual({ baseUrl: BASE_URL, apiKey: SECRET });
			expect(process.env.LITELLM_API_KEY).toBeUndefined();
			expect(process.env.LITELLM_BASE_URL).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
			if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = saved;
			if (savedKey === undefined) delete process.env.LITELLM_API_KEY;
			else process.env.LITELLM_API_KEY = savedKey;
			if (savedUrl === undefined) delete process.env.LITELLM_BASE_URL;
			else process.env.LITELLM_BASE_URL = savedUrl;
		}
	});

	test("missing .env and no env values returns undefined", () => {
		const saved = process.env.PI_CODING_AGENT_DIR;
		const dir = mkdtempSync(join(tmpdir(), "pi-web-catalog-empty-"));
		try {
			process.env.PI_CODING_AGENT_DIR = dir;
			const savedKey = process.env.LITELLM_API_KEY;
			const savedUrl = process.env.LITELLM_BASE_URL;
			delete process.env.LITELLM_API_KEY;
			delete process.env.LITELLM_BASE_URL;
			expect(readLiteLLMConfig()).toBeUndefined();
			if (savedKey !== undefined) process.env.LITELLM_API_KEY = savedKey;
			if (savedUrl !== undefined) process.env.LITELLM_BASE_URL = savedUrl;
		} finally {
			rmSync(dir, { recursive: true, force: true });
			if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = saved;
		}
	});
});
