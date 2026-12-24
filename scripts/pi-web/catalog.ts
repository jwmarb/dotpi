/**
 * catalog — the LiteLLM model catalog for the browser.
 *
 * Fetches `/model_group/info` and `/model/info` from the proxy with the
 * in-memory config read from the existing dotenv parser (`parseEnv` /
 * `envFilePath`), then whitelists `buildModels` output into browser-safe
 * items. The daemon's environment is scrubbed (env-scrub.ts strips
 * `LITELLM_*`), so the config is read from `agent/.env` into memory only:
 * `loadDotenv` is never called and `process.env` is never mutated.
 *
 * Nothing provider-shaped crosses the wire: no `apiKey`, no `baseUrl`, no
 * `thinkingLevelMap`, no `providers`. A missing config or a failed/null
 * fetch is `{items: [], error: "catalog-unavailable"}` — the error text
 * itself never carries credentials or URLs.
 *
 * @module scripts/pi-web/catalog
 */
import { readFileSync } from "node:fs";

import { envFilePath, parseEnv } from "../../agent/extensions/lib/dotenv.js";
import { buildModels } from "../../agent/extensions/litellm.js";
import type { LiteLLMModelGroupInfoResponse, LiteLLMModelInfoResponse, LiteLLMModelRecord } from "../../agent/extensions/litellm.js";

export interface ModelCatalogItem {
	id: string;
	name: string;
	reasoning: boolean;
	input: readonly ("text" | "image")[];
	cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
	contextWindow: number;
	maxTokens?: number;
	servedBy?: string;
}

export interface ModelCatalogResponse {
	items: ModelCatalogItem[];
	error?: "catalog-unavailable";
}

export interface CatalogEffects {
	config(): { baseUrl: string; apiKey: string } | undefined;
	fetchJson(url: string, apiKey: string): Promise<unknown>;
	buildModels: typeof buildModels;
}

const UNAVAILABLE: ModelCatalogResponse = { items: [], error: "catalog-unavailable" };

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

/**
 * Strict field whitelist over `buildModels` records. Anything the record
 * carries beyond the catalog fields (thinking maps, provider config,
 * credentials) is dropped by construction, not by redaction.
 */
export function whitelistModel(record: LiteLLMModelRecord): ModelCatalogItem | undefined {
	// `ProviderModelConfig` is a union (text/image variants); read through a
	// record so the whitelist checks each field's shape instead of trusting
	// the union's discriminants.
	const raw = record as unknown as Record<string, unknown>;
	if (typeof raw.id !== "string" || !raw.id || typeof raw.name !== "string" || !raw.name) return undefined;
	if (!isFiniteNumber(raw.contextWindow)) return undefined;
	const item: ModelCatalogItem = {
		id: raw.id,
		name: raw.name,
		reasoning: raw.reasoning === true,
		input: (Array.isArray(raw.input) ? raw.input : []).filter((v): v is "text" | "image" => v === "text" || v === "image"),
		contextWindow: raw.contextWindow,
	};
	const cost = raw.cost as Record<string, unknown> | undefined;
	if (cost && isFiniteNumber(cost.input) && isFiniteNumber(cost.output) && isFiniteNumber(cost.cacheRead) && isFiniteNumber(cost.cacheWrite)) {
		item.cost = { input: cost.input, output: cost.output, cacheRead: cost.cacheRead, cacheWrite: cost.cacheWrite };
	}
	if (isFiniteNumber(raw.maxTokens)) item.maxTokens = raw.maxTokens;
	if (typeof raw.servedBy === "string" && raw.servedBy) item.servedBy = raw.servedBy;
	return item;
}

export async function readModelCatalog(effects: CatalogEffects): Promise<ModelCatalogResponse> {
	const config = effects.config();
	if (!config || !config.baseUrl || !config.apiKey) return UNAVAILABLE;
	const origin = config.baseUrl.replace(/\/v1$/, "");
	let groupInfo: unknown;
	let modelInfo: unknown;
	try {
		[groupInfo, modelInfo] = await Promise.all([
			effects.fetchJson(`${origin}/model_group/info`, config.apiKey),
			effects.fetchJson(`${origin}/model/info`, config.apiKey),
		]);
	} catch {
		return UNAVAILABLE;
	}
	if (groupInfo == null || modelInfo == null) return UNAVAILABLE;
	const records = effects.buildModels(groupInfo as LiteLLMModelGroupInfoResponse, modelInfo as LiteLLMModelInfoResponse);
	const items: ModelCatalogItem[] = [];
	for (const record of records) {
		const item = whitelistModel(record);
		if (item) items.push(item);
	}
	return { items };
}

/**
 * LiteLLM config from `agent/.env` (existing dotenv parser), in memory only.
 * A non-empty `process.env` value wins when present (read-only: the scrubbed
 * daemon env normally has neither); `.env` is consulted otherwise. Never
 * calls `loadDotenv` and never writes `process.env`.
 */
export function readLiteLLMConfig(): { baseUrl: string; apiKey: string } | undefined {
	const fromEnv = (name: string): string | undefined => {
		const value = process.env[name];
		return value !== undefined && value !== "" ? value : undefined;
	};
	let parsed: Map<string, string> | undefined;
	try {
		parsed = parseEnv(readFileSync(envFilePath(), "utf8"));
	} catch {
		parsed = undefined;
	}
	const fileValue = (name: string): string | undefined => {
		const value = parsed?.get(name);
		return value !== undefined && value !== "" ? value : undefined;
	};
	const baseUrl = fromEnv("LITELLM_BASE_URL") ?? fileValue("LITELLM_BASE_URL");
	const apiKey = fromEnv("LITELLM_API_KEY") ?? fileValue("LITELLM_API_KEY");
	if (!baseUrl || !apiKey) return undefined;
	return { baseUrl, apiKey };
}

/** Production fetch: Bearer-authenticated, `null` on any failure (mirrors litellm.ts `fetchJson`, with the key passed in). */
async function fetchJson(url: string, apiKey: string): Promise<unknown> {
	try {
		const response = await fetch(url, { headers: { Authorization: `Bearer ${apiKey}` } });
		if (!response.ok) return null;
		return await response.json();
	} catch {
		return null;
	}
}

/** The real effects: dotenv-parser config, global fetch, the existing `buildModels`. */
export function createCatalogEffects(): CatalogEffects {
	return { config: readLiteLLMConfig, fetchJson, buildModels };
}
