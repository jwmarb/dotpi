import type { ThinkingLevelMap } from '@earendil-works/pi-ai';
import type { ExtensionAPI, ProviderConfig, ProviderModelConfig } from '@earendil-works/pi-coding-agent';
import { requireEnv } from './lib/dotenv.js';

/**
 * The LiteLLM provider key, read from `LITELLM_API_KEY` (see docs/adr/0042).
 *
 * Read lazily rather than at module load so a missing value fails when the
 * provider is actually being configured, where the error can be reported,
 * instead of throwing during extension import and taking the session with it.
 *
 * There is deliberately NO fallback to a literal: a fallback would mean the
 * value stays in this file, which is the whole point of moving it out.
 */
const apiKey = () => requireEnv('LITELLM_API_KEY', 'the LiteLLM provider');
const baseUrl = () => requireEnv('LITELLM_BASE_URL', 'the LiteLLM provider');

const TOKENS_PER_MILLION = 1_000_000;

export interface LiteLLMModelGroupInfo {
  model_group: string;
  providers: string[];
  max_input_tokens: number | null;
  max_output_tokens: number | null;
  input_cost_per_token: number | null;
  output_cost_per_token: number | null;
  input_cost_per_pixel: number | null;
  mode: string | null;
  tpm: number | null;
  rpm: number | null;
  supports_parallel_function_calling: boolean;
  supports_vision: boolean;
  supports_web_search: boolean;
  supports_url_context: boolean;
  supports_reasoning: boolean;
  supports_function_calling: boolean;
  supported_openai_params: string[];
  configurable_clientside_auth_params: unknown;
  is_public_model_group: boolean;
  health_status: string | null;
  health_response_time: number | null;
  health_checked_at: string | null;
}

export interface LiteLLMModelGroupInfoResponse {
  /** Optional: the cast in `fetchJson` is unchecked, and a body without it must not crash load. */
  data?: LiteLLMModelGroupInfo[];
}

export interface LiteLLMModelInfoEntry {
  model_name: string;
  litellm_params: {
    input_cost_per_token?: number;
    output_cost_per_token?: number;
    cache_creation_input_token_cost?: number | null;
    cache_read_input_token_cost?: number | null;
    api_base?: string;
    use_in_pass_through?: boolean;
    use_litellm_proxy?: boolean;
    merge_reasoning_content_in_choices?: boolean;
    model?: string;
  };
  model_info?: {
    id: string;
    db_model: boolean;
    max_input_tokens: number | null;
    max_output_tokens: number | null;
    input_cost_per_token: number | null;
    output_cost_per_token: number | null;
    cache_creation_input_token_cost: number | null;
    cache_read_input_token_cost: number | null;
    key: string;
    max_tokens: number | null;
    litellm_provider: string;
    mode: string | null;
    supports_vision: boolean | null;
    supports_function_calling: boolean | null;
    supports_reasoning: boolean | null;
    supports_prompt_caching: boolean | null;
    supported_openai_params: string[];
    /** The serving host — the self-hosted `api_base` host or the external provider anchor — the updating-gen-config skill writes; the analytics rows split local from remote by it. Absent when the deployment carries none. */
    served_by?: string;
  };
}

export interface LiteLLMModelInfoResponse {
  /** Optional for the same reason as {@link LiteLLMModelGroupInfoResponse.data}. */
  data?: LiteLLMModelInfoEntry[];
}

/**
 * Converts a per-token cost to a per-million-tokens cost for display.
 *
 * @param costPerToken - The cost per single token, or null/undefined if unknown.
 * @returns The cost per million tokens, or 0 if the input is null/undefined.
 */
function perMillionTokens(costPerToken: number | null | undefined): number {
  return costPerToken != null ? costPerToken * TOKENS_PER_MILLION : 0;
}

/**
 * Fetches JSON from a LiteLLM proxy endpoint, authenticating via Bearer token.
 *
 * Preconditions:
 * - LITELLM_API_KEY must be set (in the environment or agent/.env); throws naming it if not
 *
 * @param url - The full URL of the LiteLLM proxy endpoint.
 * @returns The parsed JSON response typed as T, or null if the request fails.
 */
async function fetchJson<T>(url: string): Promise<T | null> {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${apiKey()}` },
  });
  if (!response.ok) {
    console.error(`LiteLLM fetch failed: ${response.status} ${response.statusText} (${url})`);
    return null;
  }
  // JSON.parse returns unknown; cast to T as the proxy schema is trusted.
  return (await response.json()) as T;
}

/**
 * The two proxy responses the extension registers from — `/model_group/info`
 * and `/model/info`, fetched in parallel. The default export is one caller;
 * the analytics driver reuses it for the serving-host map (scripts/
 * analytics-report.ts), where a missing credential or an unreachable proxy is
 * caught and read as an empty map. A `null` in either position is that
 * fetch's failed (`!ok`) outcome — the callers guard.
 */
export async function fetchProxyResponses(): Promise<[LiteLLMModelGroupInfoResponse | null, LiteLLMModelInfoResponse | null]> {
  const baseOrigin = baseUrl().replace(/\/v1$/, '');
  return Promise.all([
    fetchJson<LiteLLMModelGroupInfoResponse>(`${baseOrigin}/model_group/info`),
    fetchJson<LiteLLMModelInfoResponse>(`${baseOrigin}/model/info`),
  ]);
}

/**
 * The proxy's origin hostname — the analytics renderer reads the proxy as the
 * agent's own infrastructure whatever its name shape, so its host-role
 * classification needs it. Undefined when LITELLM_BASE_URL is unset (the
 * classification then falls to the host's shape alone).
 */
export function proxyOriginHost(): string | undefined {
  try {
    return new URL(baseUrl().replace(/\/v1$/, '')).hostname;
  } catch {
    return undefined;
  }
}

/**
 * pi thinking levels mapped to the effort values the qwen model groups accept
 * upstream, verified 2026-09-18 against the live proxy.
 *
 * qwen only accepts `low` / `medium` / `xhigh` — anything else (including pi's
 * `high`, `minimal` and `max`) 400s with "Unexpected reasoning effort". Higher
 * pi levels clamp to `xhigh`, the top effort; `off` maps to `none`, the one
 * value the proxy accepts that actually disables thinking (sending no effort
 * at all would leave the model on its default, which is `xhigh`).
 */
const QWEN_THINKING_LEVEL_MAP = {
  off: 'none',
  minimal: 'low',
  low: 'low',
  medium: 'medium',
  high: 'xhigh',
  xhigh: 'xhigh',
  max: 'xhigh',
} as const;
/**
 * Claude thinking levels. `off` must be sent explicitly: Claude 5.x thinks
 * adaptively by default at the genai gateway, so omitting reasoning_effort
 * leaves thinking ON. For Claude <= 5.0 (and haiku) the genai proxy translates
 * `none` into thinking={type:"disabled"}, which really turns it off.
 *
 * LIMITATION: Claude 5.5 rejects thinking.type="disabled" upstream (400), so
 * on 5.5 `none` passes through and the model still thinks adaptively (hidden).
 * There is no request shape that disables 5.5 thinking at this gateway. On
 * `:adaptive` groups the variant's thinking wins; `none` only disables it on
 * 4.6. Verified 2026-10-12.
 */
const CLAUDE_THINKING_LEVEL_MAP = { off: 'none', xhigh: 'xhigh' } as const;
/** A registered model record: pi's provider-model config plus the serving host — `model_info.served_by` when the deployment carries one, absent otherwise. The analytics driver splits local from remote by it. */
export type LiteLLMModelRecord = ProviderModelConfig & { servedBy?: string };

/**
 * The thinking-level map a model group accepts, chosen by its prefix. Pure
 * extraction of the registration map's nested ternary, so the choice is
 * testable without a proxy.
 *
 * Typed as pi-ai's {@link ThinkingLevelMap} rather than the union of
 * the three `as const` literals, so a caller can read any level (`.max`)
 * without narrowing first; an absent level is `undefined`.
 */
export function thinkingLevelMapFor(modelGroup: string): ThinkingLevelMap {
  if (modelGroup.startsWith('qwen/')) return QWEN_THINKING_LEVEL_MAP;
  if (modelGroup.startsWith('anthropic/')) return CLAUDE_THINKING_LEVEL_MAP;
  return { xhigh: 'xhigh' } as const;
}

/**
 * The provider's model list from the two proxy responses: chat-capable groups
 * only, with per-million costs, cache rates taken from `/model/info` (the
 * first deployment of a name that defines any wins, `litellm_params` ahead of
 * `model_info`), and the bounded token defaults. Pure apart from the two
 * `no data` warnings below — the fetches stay in the default export.
 */
export function buildModels(
  groupInfo: LiteLLMModelGroupInfoResponse,
  modelInfo: LiteLLMModelInfoResponse | null,
): LiteLLMModelRecord[] {
  // Build a lookup of cache costs from /model/info keyed by model_name.
  // A model_name can appear multiple times (multiple deployments); take the
  // first entry that has cache costs defined.
  const cacheCosts = new Map<string, { cacheWrite: number; cacheRead: number }>();
  if (modelInfo) {
    // `?? []`: `fetchJson`'s cast is unchecked, so a body without `data`
    // must read as "no models", not crash extension load. The warning is the
    // only signal here — the `!ok` path in `fetchJson` already console.errors,
    // so a 200 that carries no list is a misconfigured endpoint, and silence
    // would mean zero cache costs with nothing printed to say why.
    if (modelInfo.data === undefined)
      console.warn('LiteLLM /model/info returned no "data" list; every cache cost stays zero');
    for (const entry of modelInfo.data ?? []) {
      if (cacheCosts.has(entry.model_name)) continue;
      const cacheWrite =
        entry.litellm_params.cache_creation_input_token_cost ?? entry.model_info?.cache_creation_input_token_cost;
      const cacheRead =
        entry.litellm_params.cache_read_input_token_cost ?? entry.model_info?.cache_read_input_token_cost;
      if (cacheWrite != null || cacheRead != null) {
        cacheCosts.set(entry.model_name, {
          cacheWrite: perMillionTokens(cacheWrite),
          cacheRead: perMillionTokens(cacheRead),
        });
      }
    }
  }

  // The serving host per model group: the first deployment carrying
  // `model_info.served_by` wins — the same first-wins rule as the cache
  // costs. A deployment without one leaves the record without one.
  const servedBy = new Map<string, string>();
  for (const entry of modelInfo?.data ?? []) {
    if (servedBy.has(entry.model_name)) continue;
    const host = entry.model_info?.served_by;
    if (host !== undefined) servedBy.set(entry.model_name, host);
  }

  // The same unchecked cast on the primary response: an absent `data` is a
  // misconfigured proxy, not an empty gateway, so name the endpoint instead of
  // registering zero models in silence.
  if (groupInfo.data === undefined)
    console.warn('LiteLLM /model_group/info returned no "data" list; registering zero models');
  const chatModels = (groupInfo.data ?? []).filter((m) => m.mode == null || m.mode === 'chat' || m.mode === 'completion');

  return chatModels.map((m) => {
    const cache = cacheCosts.get(m.model_group);
    const host = servedBy.get(m.model_group);
    return {
      id: m.model_group,
      name: m.model_group,
      reasoning: m.supports_reasoning,
      thinkingLevelMap: m.supports_reasoning ? thinkingLevelMapFor(m.model_group) : undefined,
      input: m.supports_vision ? (['text', 'image'] as const) : (['text'] as const),
      cost: {
        input: perMillionTokens(m.input_cost_per_token),
        output: perMillionTokens(m.output_cost_per_token),
        cacheRead: cache?.cacheRead ?? 0,
        cacheWrite: cache?.cacheWrite ?? 0,
      },
      contextWindow: m.max_input_tokens ?? 262_144,
      // This gateway reports max_output_tokens: null for most model groups, and
      // the old `?? 256_000` fallback made maxTokens ~= contextWindow. pi's
      // clampMaxTokensToContext (pi-ai/api/simple-options.js) then computes
      //   available = contextWindow - estimate(context) - 4096
      // and sends min(maxTokens, available) as max_tokens -- so the completion
      // reservation absorbed the entire remaining window. Because `estimate`
      // is a char/4 heuristic (utils/estimate.js) it undercounts dense scraped
      // markdown by ~16%, which is more than the fixed 4096 safety margin, so
      // input + max_tokens overshot the 262144 limit and litellm returned a
      // hard 400 (observed: run sub-72cc, over by 1581 then 106 tokens, at
      // only ~10-14% real context use). Compaction cannot fix this: freeing
      // input just hands the same space back to the reservation.
      //
      // A bounded default keeps max_tokens well clear of the window while
      // staying larger than any reply we actually want.
      maxTokens: m.max_output_tokens ?? 32_768,
      ...(host !== undefined ? { servedBy: host } : {}),
    };
  });
}

/**
 * LiteLLM proxy extension. Fetches model metadata from a LiteLLM proxy and
 * registers it as a provider, including per-token costs and cache read/write rates.
 *
 * Preconditions:
 * - LITELLM_BASE_URL and LITELLM_API_KEY must be set (in the environment or
 *   agent/.env); throws naming the missing variable if not.
 * - The LiteLLM proxy at LITELLM_BASE_URL must be reachable.
 *
 * @param pi - The Pi extension API handle.
 */
export default async function (pi: ExtensionAPI) {
  const [groupInfo, modelInfo] = await fetchProxyResponses();

  if (!groupInfo) return;

  pi.registerProvider('litellm', {
    baseUrl: baseUrl(),
    apiKey: apiKey(),
    api: 'openai-completions',
    models: buildModels(groupInfo, modelInfo),
  } satisfies ProviderConfig);
}
