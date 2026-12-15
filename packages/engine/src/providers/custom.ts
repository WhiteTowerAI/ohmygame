// Custom providers and provider settings: custom services (by address and API), built-in provider Base URL overrides,
// disabled providers, and hidden models. Kept in <home>/providers.json; language providers and Base URL overrides are
// written into Pi's models.json (keys named as variables there, given through Pi's environment).
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { defineEntry, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { netFetch } from "../core/network.ts";
import { projectRoot } from "../project/paths.ts";
import { readStored, refuseUnreadable, stringsOf, type Stored, writeStored } from "../core/stored.ts";

/** The APIs a custom provider may speak: four for language models (Pi's names), one for pictures. */
export const CUSTOM_APIS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai", "openai-images"] as const;
export type CustomApi = (typeof CUSTOM_APIS)[number];

/** Pi's thinking levels, least to greatest. */
export const CUSTOM_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type CustomThinkingLevel = (typeof CUSTOM_THINKING_LEVELS)[number];

/** Pi's OpenAI-completions thinking parameter formats (when omitted, Pi auto-detects from the provider URL). */
export const CUSTOM_THINKING_FORMATS = ["openai", "openrouter", "deepseek", "qwen", "qwen-chat-template", "zai", "together"] as const;
export type CustomThinkingFormat = (typeof CUSTOM_THINKING_FORMATS)[number];

const FORMAT_SET = new Set<string>(CUSTOM_THINKING_FORMATS);
const STANDARD_THINKING_LEVELS = new Set<CustomThinkingLevel>(["off", "minimal", "low", "medium", "high"]);

const own = <T>(record: Record<string, T> | undefined, key: string): T | undefined =>
  record && Object.hasOwn(record, key) ? record[key] : undefined;

export interface CustomModelConfig {
  /** Optional display name shown in pickers. */
  name?: string;
  /** Whether the model supports thinking / reasoning levels in Pi. */
  reasoning?: boolean;
  /** Supported thinking levels when `reasoning` is true (defaults to Pi's off..high when omitted). */
  thinkingLevels?: CustomThinkingLevel[];
  /** OpenAI-completions thinking parameter format (ignored for other wire APIs). */
  thinkingFormat?: CustomThinkingFormat;
  /** Whether the model accepts image inputs (`["text", "image"]` in Pi). */
  vision?: boolean;
  /** Context window in tokens (Pi default: 128000). */
  contextWindow?: number;
  /** Maximum output tokens per reply (Pi default: 16384). */
  maxTokens?: number;
}

export interface CustomProvider {
  id: string;
  name: string;
  /** Its API's address, with /v1 when the service has it. */
  url: string;
  api: CustomApi;
  models: string[];
  /** Subset of `models` discovered from `/models`; delisted entries are pruned on `--refresh`, while other models stay manual. */
  discoveredModels?: string[];
  /** Optional per-model capability overrides synced into Pi's models.json. */
  modelConfigs?: Record<string, CustomModelConfig>;
}

export interface BuiltInExtraModels {
  models: string[];
  modelConfigs?: Record<string, CustomModelConfig>;
}

export interface ProvidersState {
  custom: CustomProvider[];
  /** Built-in provider id -> custom Base URL override (for Pi language providers). */
  urls: Record<string, string>;
  /** Built-in language provider id -> user-added extra models synced into Pi's models.json. */
  extraModels: Record<string, BuiltInExtraModels>;
  /** Disabled provider ids (built-in, plugin, or custom): keys and models stay kept, not offered to agents/gen. */
  disabled: string[];
  /** Model ids hidden from pickers (`<owner>/<model>`), still shown in Settings › Providers to turn back on. */
  hiddenModels: string[];
}

const FILE = "providers.json";
/** Pi's own providers: a custom one by the same name would replace Pi's. */
const PI_PROVIDERS = new Set("amazon-bedrock ant-ling anthropic azure baseten cerebras cloudflare-ai-gateway cloudflare-workers-ai deepseek fireworks github-copilot google-vertex google groq huggingface kimi-coding meta minimax-cn minimax mistral moonshotai-cn moonshotai nvidia openai-codex openai opencode-go opencode openrouter qwen-token-plan-cn qwen-token-plan-individual-cn qwen-token-plan-individual qwen-token-plan radius together typesafe vercel-ai-gateway xai xiaomi-token-plan-ams xiaomi-token-plan-cn xiaomi-token-plan-sgp xiaomi zai-coding-cn zai".split(" "));

export const isImageApi = (api: CustomApi) => api === "openai-images";

/** The variable Pi reads a custom provider's key from. */
export const keyVariable = (id: string) => `OMG_PROVIDER_KEY_${id.toUpperCase().replaceAll("-", "_")}`;

const EMPTY_STATE: ProvidersState = { custom: [], urls: {}, extraModels: {}, disabled: [], hiddenModels: [] };

const positiveInt = (value: unknown, min: number, max: number): number | undefined => {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const rounded = Math.round(value);
  return rounded >= min && rounded <= max ? rounded : undefined;
};

/** Sanitizes a per-model override object; returns undefined when empty. */
export function cleanModelConfig(raw: unknown, api?: CustomApi): CustomModelConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const out: CustomModelConfig = {};
  if (typeof value.name === "string" && value.name.trim()) out.name = value.name.trim().slice(0, 80);
  if (typeof value.reasoning === "boolean") out.reasoning = value.reasoning;
  const rawLevels = value.thinkingLevels;
  const pickedLevels = Array.isArray(rawLevels) ? CUSTOM_THINKING_LEVELS.filter((level) => rawLevels.includes(level)) : [];
  const validFormat =
    (!api || api === "openai-completions") && typeof value.thinkingFormat === "string" && FORMAT_SET.has(value.thinkingFormat)
      ? (value.thinkingFormat as CustomThinkingFormat)
      : undefined;
  if (out.reasoning === undefined && (pickedLevels.length > 0 || validFormat !== undefined)) out.reasoning = true;
  if (out.reasoning === true && pickedLevels.length) out.thinkingLevels = pickedLevels;
  if (out.reasoning === true && validFormat) out.thinkingFormat = validFormat;
  if (typeof value.vision === "boolean") out.vision = value.vision;
  const contextWindow = positiveInt(value.contextWindow, 1024, 10_000_000);
  if (contextWindow !== undefined) out.contextWindow = contextWindow;
  const maxTokens = positiveInt(value.maxTokens, 1, 2_000_000);
  if (maxTokens !== undefined && (contextWindow === undefined || maxTokens <= contextWindow)) out.maxTokens = maxTokens;
  return Object.keys(out).length ? out : undefined;
}

/** Keeps only unique discovered model ids that belong to `models`; returns undefined when empty. */
export function pruneDiscoveredModels(models: readonly string[], discovered?: readonly string[]): string[] | undefined {
  if (!Array.isArray(discovered) || !discovered.length) return undefined;
  const allowed = new Set(models);
  const kept: string[] = [];
  const seen = new Set<string>();
  for (const raw of discovered) {
    if (typeof raw !== "string") continue;
    const id = raw.trim();
    if (!id || !allowed.has(id) || seen.has(id)) continue;
    seen.add(id);
    kept.push(id);
  }
  return kept.length ? kept : undefined;
}

/** Keeps only non-empty model configs belonging to `models` (and clears all for image providers). */
export function pruneModelConfigs(
  models: readonly string[],
  api?: CustomApi,
  configs?: Record<string, CustomModelConfig>,
): Record<string, CustomModelConfig> | undefined {
  if ((api && isImageApi(api)) || !configs) return undefined;
  const allowed = new Set(models);
  const kept: [string, CustomModelConfig][] = [];
  for (const [id, raw] of Object.entries(configs)) {
    if (!allowed.has(id)) continue;
    const clean = cleanModelConfig(raw, api);
    if (clean) kept.push([id, clean]);
  }
  return kept.length ? Object.fromEntries(kept) : undefined;
}

/** Best-effort default capabilities for well-known model families routed through custom proxies/relays. */
export function inferModelConfig(id: string): CustomModelConfig | undefined {
  // Strip optional vendor prefix such as `anthropic/claude-opus-4-6` or `openai/gpt-5`.
  const lower = id.toLowerCase();
  const bare = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
  if (/^claude-(?:opus|sonnet|haiku)-4/.test(bare) || bare.startsWith("claude-3-7-sonnet")) {
    return { reasoning: true, vision: true, contextWindow: 200_000, maxTokens: 32_768 };
  }
  if (/^claude-3-5-(?:sonnet|haiku)/.test(bare)) {
    return { vision: true, contextWindow: 200_000, maxTokens: 8_192 };
  }
  if (/^gpt-6(?:[.-]|$)/.test(bare)) {
    return { reasoning: true, vision: true, contextWindow: 400_000, maxTokens: 128_000 };
  }
  if (/^gpt-5(?:[.-]|$)/.test(bare)) {
    return { reasoning: true, vision: true, contextWindow: 400_000, maxTokens: 65_536 };
  }
  if (/^o[134](?:[.-]|$)/.test(bare)) {
    return { reasoning: true, vision: true, contextWindow: 200_000, maxTokens: 32_768 };
  }
  if (/^gpt-4\.1(?:[.-]|$)/.test(bare)) {
    return { vision: true, contextWindow: 1_000_000, maxTokens: 32_768 };
  }
  if (/^gpt-4o(?:[.-]|$)/.test(bare)) {
    return { vision: true, contextWindow: 128_000, maxTokens: 16_384 };
  }
  if (/^gemini-(?:2\.5|3)(?:[.-]|$)/.test(bare)) {
    return { reasoning: true, vision: true, contextWindow: 1_000_000, maxTokens: 65_536 };
  }
  if (/^deepseek-(?:r1|reasoner)(?:[.-]|$)/.test(bare)) {
    return { reasoning: true, contextWindow: 128_000, maxTokens: 32_768 };
  }
  if (/^(?:qwq|qwen3)(?:[.-]|$)/.test(bare)) {
    return { reasoning: true, contextWindow: 128_000, maxTokens: 16_384 };
  }
  return undefined;
}

/** Canonical models.dev providers preferred when resolving a bare model id without an explicit provider hint. */
const MODELS_DEV_PREFERRED = ["openai", "anthropic", "google", "deepseek", "xai", "mistral", "moonshotai", "minimax", "openrouter"];
const MODELS_DEV_TTL_MS = 6 * 60 * 60 * 1000;
const MODELS_DEV_RETRY_MS = 5 * 60 * 1000;
const MODELS_DEV_DEFAULT_URL = "https://models.dev/api.json";

type ModelsDevCatalog = Record<string, { models?: Record<string, Record<string, unknown>> }>;
const modelsDevCache = new Map<string, { at: number; data: ModelsDevCatalog }>();
const modelsDevFailedAt = new Map<string, number>();
const modelsDevInFlight = new Map<string, Promise<ModelsDevCatalog | undefined>>();

async function fetchModelsDev(signal?: AbortSignal): Promise<ModelsDevCatalog | undefined> {
  const url = process.env.OMG_MODELS_DEV_URL ?? (process.env.PI_OFFLINE || process.env.VITEST ? "off" : MODELS_DEV_DEFAULT_URL);
  if (!url || url === "off") return undefined;
  const now = Date.now();
  const cached = modelsDevCache.get(url);
  if (cached && now - cached.at < MODELS_DEV_TTL_MS) return cached.data;
  const failedAt = modelsDevFailedAt.get(url);
  if (failedAt !== undefined && now - failedAt < MODELS_DEV_RETRY_MS) return cached?.data;
  if (signal?.aborted) return cached?.data;
  let pending = modelsDevInFlight.get(url);
  if (!pending) {
    // Decouple the shared catalog fetch from any single caller's abort signal so concurrent callers reuse one request.
    pending = (async () => {
      try {
        const response = await netFetch(url, {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(4_000),
        });
        if (!response.ok) {
          modelsDevFailedAt.set(url, Date.now());
          return cached?.data;
        }
        const data = (await response.json()) as ModelsDevCatalog;
        if (!data || typeof data !== "object" || Array.isArray(data)) {
          modelsDevFailedAt.set(url, Date.now());
          return cached?.data;
        }
        modelsDevFailedAt.delete(url);
        modelsDevCache.set(url, { at: Date.now(), data });
        return data;
      } catch {
        modelsDevFailedAt.set(url, Date.now());
        return cached?.data;
      } finally {
        if (modelsDevInFlight.get(url) === pending) modelsDevInFlight.delete(url);
      }
    })();
    modelsDevInFlight.set(url, pending);
  }
  if (!signal) return pending;
  return new Promise<ModelsDevCatalog | undefined>((resolve) => {
    const onAbort = () => resolve(cached?.data);
    signal.addEventListener("abort", onAbort, { once: true });
    void pending.then((data) => {
      signal.removeEventListener("abort", onAbort);
      resolve(data);
    });
  });
}

function modelsDevEntryToConfig(raw: Record<string, unknown>, id: string, api: CustomApi): CustomModelConfig | undefined {
  const out: CustomModelConfig = {};
  if (typeof raw.name === "string" && raw.name.trim() && raw.name.trim() !== id) out.name = raw.name.trim();
  if (typeof raw.reasoning === "boolean") out.reasoning = raw.reasoning;
  const modalities = raw.modalities && typeof raw.modalities === "object" ? (raw.modalities as Record<string, unknown>) : undefined;
  if (Array.isArray(modalities?.input)) {
    const inputs = modalities.input.filter((item): item is string => typeof item === "string");
    if (inputs.length) out.vision = inputs.includes("image");
  }
  const limit = raw.limit && typeof raw.limit === "object" ? (raw.limit as Record<string, unknown>) : undefined;
  if (typeof limit?.context === "number") out.contextWindow = limit.context;
  if (typeof limit?.output === "number") out.maxTokens = limit.output;
  return cleanModelConfig(out, api);
}

/** Per-million-token API pricing (USD) from models.dev. */
export interface ModelCost {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

function modelsDevSearchOrder(catalog: ModelsDevCatalog, providerHint?: string): string[] {
  const mappedHint = providerHint === "moonshot" ? "moonshotai" : providerHint;
  return [
    ...(mappedHint && own(catalog, mappedHint) ? [mappedHint] : []),
    ...MODELS_DEV_PREFERRED.filter((id) => id !== mappedHint && own(catalog, id)),
    ...Object.keys(catalog).filter((id) => id !== mappedHint && !MODELS_DEV_PREFERRED.includes(id)),
  ];
}

const stripOhMyGame = (id: string) => (id.startsWith(`${OHMYGAME_PROVIDER}/`) ? id.slice(OHMYGAME_PROVIDER.length + 1) : id);

function findModelsDevEntry(catalog: ModelsDevCatalog, id: string, searchOrder: readonly string[]): Record<string, unknown> | undefined {
  const stripped = stripOhMyGame(id);
  const bare = stripped.includes("/") ? stripped.slice(stripped.lastIndexOf("/") + 1) : stripped;
  for (const providerId of searchOrder) {
    const models = own(catalog, providerId)?.models;
    if (!models || typeof models !== "object") continue;
    const raw = own(models, stripped) ?? own(models, bare);
    if (raw) return raw;
  }
  return undefined;
}

function modelsDevEntryToCost(raw: Record<string, unknown>): ModelCost | undefined {
  const cost = raw.cost && typeof raw.cost === "object" ? (raw.cost as Record<string, unknown>) : undefined;
  const finite = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);
  const input = finite(cost?.input);
  const output = finite(cost?.output);
  if (input === undefined || output === undefined) return undefined;
  const cacheRead = finite(cost?.cache_read);
  const cacheWrite = finite(cost?.cache_write);
  return { input, output, ...(cacheRead !== undefined ? { cacheRead } : {}), ...(cacheWrite !== undefined ? { cacheWrite } : {}) };
}

/**
 * Looks up real model capabilities (name, reasoning, vision, context/output limits) from models.dev for newly added
 * models. Best-effort: returns `{}` offline or on timeout so model addition never blocks on external network access.
 */
export async function lookupModelsDev(
  ids: readonly string[],
  api: CustomApi,
  providerHint?: string,
  signal?: AbortSignal,
): Promise<Record<string, CustomModelConfig>> {
  if (!ids.length || isImageApi(api)) return {};
  const catalog = await fetchModelsDev(signal);
  if (!catalog) return {};
  const searchOrder = modelsDevSearchOrder(catalog, providerHint);
  const found: Record<string, CustomModelConfig> = {};
  for (const id of ids) {
    const raw = findModelsDevEntry(catalog, id, searchOrder);
    if (!raw) continue;
    const config = modelsDevEntryToConfig(raw, id, api);
    if (config) found[id] = config;
  }
  return found;
}

/**
 * Looks up per-million-token USD API pricing from models.dev for estimating usage value on models whose agent didn't
 * report `costUsd`. Best-effort: returns `{}` offline or on timeout.
 */
export async function lookupModelsDevCosts(ids: readonly string[], signal?: AbortSignal): Promise<Record<string, ModelCost>> {
  const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
  if (!unique.length) return {};
  const catalog = await fetchModelsDev(signal);
  if (!catalog) return {};
  const defaultOrder = modelsDevSearchOrder(catalog);
  const found: Record<string, ModelCost> = {};
  for (const id of unique) {
    const stripped = stripOhMyGame(id);
    const hint = stripped.includes("/") ? stripped.slice(0, stripped.indexOf("/")) : undefined;
    const order = hint ? modelsDevSearchOrder(catalog, hint) : defaultOrder;
    const raw = findModelsDevEntry(catalog, id, order);
    if (!raw) continue;
    const cost = modelsDevEntryToCost(raw);
    if (cost) found[id] = cost;
  }
  return found;
}

/** Estimates USD API value for a token bucket using per-million-token rates from models.dev. */
export function estimateTokenCost(usage: { input: number; output: number; cacheRead: number; cacheWrite: number }, cost: ModelCost): number {
  const total =
    (usage.input * cost.input + usage.output * cost.output + usage.cacheRead * (cost.cacheRead ?? cost.input) + usage.cacheWrite * (cost.cacheWrite ?? cost.input)) / 1_000_000;
  return Number.isFinite(total) && total > 0 ? Math.round(total * 1e6) / 1e6 : 0;
}

/** Merges inferred defaults, models.dev metadata, endpoint metadata, and existing user config (existing models keep their current config untouched). */
export function mergeModelConfigs(
  models: readonly string[],
  api: CustomApi,
  discovered: Record<string, CustomModelConfig> = {},
  existing: Record<string, CustomModelConfig> = {},
  knownModels?: ReadonlySet<string>,
  catalog: Record<string, CustomModelConfig> = {},
): Record<string, CustomModelConfig> | undefined {
  if (isImageApi(api)) return undefined;
  const entries: [string, CustomModelConfig][] = [];
  for (const id of models) {
    if (knownModels?.has(id)) {
      const kept = cleanModelConfig(own(existing, id), api);
      if (kept) entries.push([id, kept]);
      continue;
    }
    const user = own(existing, id);
    const fromEndpoint = own(discovered, id);
    const fromCatalog = own(catalog, id);
    const inferred = user || fromCatalog ? undefined : inferModelConfig(id);
    const combined = cleanModelConfig({ ...inferred, ...fromCatalog, ...fromEndpoint, ...user }, api);
    if (combined) entries.push([id, combined]);
  }
  return entries.length ? Object.fromEntries(entries) : undefined;
}

/** Formats one custom model entry for Pi's models.json, keeping unconfigured models as bare `{ id }`. */
function toPiModel(id: string, api: CustomApi, config?: CustomModelConfig): Record<string, unknown> {
  const entry: Record<string, unknown> = { id };
  if (!config) return entry;
  if (config.name) entry.name = config.name;
  if (config.reasoning !== undefined) entry.reasoning = config.reasoning;
  if (config.reasoning && config.thinkingLevels?.length) {
    const allowed = new Set<CustomThinkingLevel>(config.thinkingLevels);
    const map: Record<string, string | null> = {};
    for (const level of CUSTOM_THINKING_LEVELS) {
      if (STANDARD_THINKING_LEVELS.has(level)) {
        // Leave allowed standard levels unset so Pi keeps each wire API's native mapping (e.g. "none" for OpenAI Responses off).
        if (!allowed.has(level)) map[level] = null;
      } else if (allowed.has(level)) {
        // Google's SDK thinking enum stops at XHIGH; map `max` to "xhigh" there so it never throws locally.
        map[level] = level === "max" && api === "google-generative-ai" ? "xhigh" : level;
      }
    }
    if (Object.keys(map).length) entry.thinkingLevelMap = map;
  }
  if (config.vision !== undefined) entry.input = config.vision ? ["text", "image"] : ["text"];
  if (config.contextWindow !== undefined) entry.contextWindow = config.contextWindow;
  if (config.maxTokens !== undefined) entry.maxTokens = config.maxTokens;
  if (api === "openai-completions" && config.reasoning && config.thinkingFormat) {
    entry.compat = { thinkingFormat: config.thinkingFormat };
  }
  return entry;
}

const loadState = (home: string): Stored<ProvidersState> =>
  readStored(path.join(home, FILE), EMPTY_STATE, (value) => {
    if (value.version !== 1 || !Array.isArray(value.custom)) return undefined;
    const urls = value.urls && typeof value.urls === "object" && !Array.isArray(value.urls) ? (stringsOf(value.urls as Record<string, unknown>) ?? {}) : {};
    const extraModels: Record<string, BuiltInExtraModels> = {};
    if (value.extraModels && typeof value.extraModels === "object" && !Array.isArray(value.extraModels)) {
      for (const [id, raw] of Object.entries(value.extraModels as Record<string, unknown>)) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
        const entry = raw as { models?: unknown; modelConfigs?: Record<string, CustomModelConfig> };
        const list = Array.isArray(entry.models) ? [...new Set(entry.models.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim()))] : [];
        if (!list.length) continue;
        const modelConfigs = pruneModelConfigs(list, undefined, entry.modelConfigs);
        extraModels[id] = { models: list, ...(modelConfigs ? { modelConfigs } : {}) };
      }
    }
    const disabled = Array.isArray(value.disabled) ? value.disabled.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
    const hiddenModels = Array.isArray(value.hiddenModels) ? value.hiddenModels.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
    const custom = (value.custom as CustomProvider[]).map((provider) => {
      const models = Array.isArray(provider.models) ? provider.models : [];
      const discoveredModels = pruneDiscoveredModels(models, provider.discoveredModels);
      const modelConfigs = pruneModelConfigs(models, provider.api, provider.modelConfigs);
      return {
        id: provider.id,
        name: provider.name,
        url: provider.url,
        api: provider.api,
        models,
        ...(discoveredModels ? { discoveredModels } : {}),
        ...(modelConfigs ? { modelConfigs } : {}),
      };
    });
    return { custom, urls, extraModels, disabled, hiddenModels };
  });

export const readProvidersState = (home: string): ProvidersState => loadState(home).value;
export const readCustom = (home: string): CustomProvider[] => readProvidersState(home).custom;
export const readDisabledProviders = (home: string): Set<string> => new Set(readProvidersState(home).disabled);
export const readHiddenModels = (home: string): Set<string> => new Set(readProvidersState(home).hiddenModels);

/**
 * Saves providers.json and syncs custom language providers and built-in Base URL overrides into Pi's models.json,
 * leaving everything else in models.json as it is. A models.json that can't be read is left alone and stops the change.
 */
export function saveProvidersState(
  home: string,
  state: ProvidersState,
  options: {
    dropped?: string[];
    piUrls?: Record<string, string>;
    droppedPiUrls?: string[];
    piExtras?: Record<string, { api: CustomApi; models: string[]; modelConfigs?: Record<string, CustomModelConfig> }>;
    droppedPiExtras?: string[];
  } = {},
): void {
  refuseUnreadable(loadState(home), path.join(home, FILE));
  const disabled = new Set(state.disabled);
  const piFile = path.join(home, "pi", "models.json");
  const models = readPiModels(home);
  const providers = { ...models.providers } as Record<string, Record<string, unknown>>;
  for (const id of options.dropped ?? []) delete providers[id];
  const cleanedCustom = state.custom.map((provider) => {
    const discoveredModels = pruneDiscoveredModels(provider.models, provider.discoveredModels);
    const modelConfigs = pruneModelConfigs(provider.models, provider.api, provider.modelConfigs);
    return {
      id: provider.id,
      name: provider.name,
      url: provider.url,
      api: provider.api,
      models: provider.models,
      ...(discoveredModels ? { discoveredModels } : {}),
      ...(modelConfigs ? { modelConfigs } : {}),
    };
  });
  for (const provider of cleanedCustom) {
    delete providers[provider.id];
    if (isImageApi(provider.api) || disabled.has(provider.id)) continue;
    providers[provider.id] = {
      baseUrl: provider.url,
      api: provider.api,
      apiKey: `$${keyVariable(provider.id)}`,
      models: provider.models.map((id) => toPiModel(id, provider.api, own(provider.modelConfigs, id))),
    };
  }
  for (const piId of options.droppedPiUrls ?? []) {
    const existing = providers[piId];
    if (!existing) continue;
    const { baseUrl: _removed, ...rest } = existing;
    if (Object.keys(rest).length) providers[piId] = rest;
    else delete providers[piId];
  }
  for (const [piId, url] of Object.entries(options.piUrls ?? {})) {
    if (url) providers[piId] = { ...providers[piId], baseUrl: url };
  }
  for (const piId of options.droppedPiExtras ?? []) {
    const existing = providers[piId];
    if (!existing) continue;
    const { models: _removed, ...rest } = existing;
    if (Object.keys(rest).length) providers[piId] = rest;
    else delete providers[piId];
  }
  for (const [piId, extra] of Object.entries(options.piExtras ?? {})) {
    if (!extra.models.length) continue;
    providers[piId] = {
      ...providers[piId],
      models: extra.models.map((id) => ({ ...toPiModel(id, extra.api, own(extra.modelConfigs, id)), api: extra.api })),
    };
  }
  writeStored(piFile, { ...models, providers });
  const cleanedExtras: Record<string, BuiltInExtraModels> = {};
  for (const [id, extra] of Object.entries(state.extraModels)) {
    const unique = [...new Set(extra.models.map((item) => item.trim()).filter(Boolean))];
    if (!unique.length) continue;
    const modelConfigs = pruneModelConfigs(unique, undefined, extra.modelConfigs);
    cleanedExtras[id] = { models: unique, ...(modelConfigs ? { modelConfigs } : {}) };
  }
  writeStored(path.join(home, FILE), {
    version: 1,
    custom: cleanedCustom,
    ...(Object.keys(state.urls).length ? { urls: state.urls } : {}),
    ...(Object.keys(cleanedExtras).length ? { extraModels: cleanedExtras } : {}),
    ...(state.disabled.length ? { disabled: state.disabled } : {}),
    ...(state.hiddenModels.length ? { hiddenModels: state.hiddenModels } : {}),
  });
}

/** Pi's provider for OhMyGame's models, through the engine's gateway (gateway.ts): written by the engine, not a custom one. */
export const OHMYGAME_PROVIDER = "ohmygame";

/** Pi's models.json, or an empty one; throws when it is there but can't be read. */
export function readPiModels(home: string): { providers?: Record<string, unknown> } {
  const piFile = path.join(home, "pi", "models.json");
  if (!existsSync(piFile)) return {};
  try {
    return JSON.parse(readFileSync(piFile, "utf8")) as { providers?: Record<string, unknown> };
  } catch {
    throw new EngineError("failed", `Pi's ${piFile} can't be read, so it is left as it is; fix or remove it, then add the provider again.`);
  }
}

/** Pi's provider `id` as it is in models.json, if it is there. */
export function piProvider(home: string, id: string): Record<string, unknown> | undefined {
  try {
    return readPiModels(home).providers?.[id] as Record<string, unknown> | undefined;
  } catch {
    return undefined;
  }
}

/** Whether Pi's models.json has provider `id` with at least one model. */
export function piProviderHasModels(home: string, id: string): boolean {
  const provider = piProvider(home, id);
  return Array.isArray(provider?.models) && provider.models.length > 0;
}

/** Puts Pi's provider `id` into models.json as `value`, or takes it out, leaving everything else as it is. */
export function setPiProvider(home: string, id: string, value: Record<string, unknown> | undefined): void {
  const models = readPiModels(home);
  const providers = { ...models.providers };
  if (value) providers[id] = value;
  else if (!(id in providers)) return;
  else delete providers[id];
  writeStored(path.join(home, "pi", "models.json"), { ...models, providers });
}

/** An id for `name`, unlike the others and Pi's own providers. */
export function customId(name: string, taken: (id: string) => boolean): string {
  const base = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").replace(/^(\d)/, "p$1") || "custom";
  let id = PI_PROVIDERS.has(base) || base === OHMYGAME_PROVIDER ? `${base}-custom` : base;
  for (let n = 2; taken(id); n++) id = `${base}-${n}`;
  return id;
}

/** Extracts optional capability metadata from one `/models` entry (OpenRouter, Gemini, vLLM, OpenAI-compat). */
function extractModelConfig(raw: Record<string, unknown>, api: CustomApi): CustomModelConfig | undefined {
  const out: CustomModelConfig = {};
  const contextWindow =
    positiveInt(raw.context_length, 1024, 10_000_000) ??
    positiveInt(raw.context_window, 1024, 10_000_000) ??
    positiveInt(raw.inputTokenLimit, 1024, 10_000_000) ??
    positiveInt(raw.max_model_len, 1024, 10_000_000);
  if (contextWindow !== undefined) out.contextWindow = contextWindow;

  const topProvider = raw.top_provider && typeof raw.top_provider === "object" ? (raw.top_provider as Record<string, unknown>) : undefined;
  const maxTokens =
    positiveInt(topProvider?.max_completion_tokens, 1, 2_000_000) ??
    positiveInt(raw.max_completion_tokens, 1, 2_000_000) ??
    positiveInt(raw.max_output_tokens, 1, 2_000_000) ??
    positiveInt(raw.outputTokenLimit, 1, 2_000_000);
  if (maxTokens !== undefined && (contextWindow === undefined || maxTokens <= contextWindow)) out.maxTokens = maxTokens;

  const architecture = raw.architecture && typeof raw.architecture === "object" ? (raw.architecture as Record<string, unknown>) : undefined;
  const modalities = raw.modalities && typeof raw.modalities === "object" ? (raw.modalities as Record<string, unknown>) : undefined;
  const capabilities = raw.capabilities && typeof raw.capabilities === "object" ? (raw.capabilities as Record<string, unknown>) : undefined;
  const inputs = Array.isArray(architecture?.input_modalities) ? architecture.input_modalities : Array.isArray(modalities?.input) ? modalities.input : undefined;
  if (inputs?.includes("image") || raw.vision === true || capabilities?.vision === true) out.vision = true;
  else if (raw.vision === false || capabilities?.vision === false || (inputs && inputs.length > 0)) out.vision = false;

  const params = Array.isArray(raw.supported_parameters) ? raw.supported_parameters : undefined;
  if (params?.includes("reasoning") || params?.includes("include_reasoning") || raw.reasoning === true || raw.thinking === true || capabilities?.reasoning === true) {
    out.reasoning = true;
  } else if (raw.reasoning === false || raw.thinking === false || capabilities?.reasoning === false) {
    out.reasoning = false;
  }
  return cleanModelConfig(out, api);
}

/** The models the service lists (`GET <url>/models`), along with any capability metadata the endpoint reports. */
export async function discoverModels(
  url: string,
  api: CustomApi,
  key: string | undefined,
  signal: AbortSignal,
): Promise<{ models: string[]; modelConfigs: Record<string, CustomModelConfig>; truncated: boolean }> {
  const base = url.replace(/\/+$/, "");
  const headers: Record<string, string> =
    api === "anthropic-messages"
      ? { "anthropic-version": "2023-06-01", ...(key ? { "x-api-key": key } : {}) }
      : api === "google-generative-ai"
        ? key
          ? { "x-goog-api-key": key }
          : {}
        : key
          ? { authorization: `Bearer ${key}` }
          : {};
  const response = await netFetch(`${base}/models`, { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = (await response.json()) as { data?: Record<string, unknown>[]; models?: Record<string, unknown>[]; has_more?: unknown; nextPageToken?: unknown };
  const items = api === "google-generative-ai" && Array.isArray(body.models) ? body.models : Array.isArray(body.data) ? body.data : [];
  const models: string[] = [];
  const seen = new Set<string>();
  const configEntries: [string, CustomModelConfig][] = [];
  let truncated = body.has_more === true || (typeof body.nextPageToken === "string" && body.nextPageToken.length > 0);
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const rawId = api === "google-generative-ai" && Array.isArray(body.models) ? (typeof item.name === "string" ? item.name.replace(/^models\//, "") : undefined) : item.id;
    if (typeof rawId !== "string" || !rawId || seen.has(rawId)) continue;
    if (models.length >= 500) {
      truncated = true;
      break;
    }
    seen.add(rawId);
    models.push(rawId);
    const meta = extractModelConfig(item, api);
    if (meta) configEntries.push([rawId, meta]);
  }
  if (!models.length) throw new Error("it lists none");
  return { models, modelConfigs: Object.fromEntries(configEntries), truncated };
}

/** The sizes OpenAI-compatible Images APIs take for each shape. */
const SIZES: Record<string, string> = { "1:1": "1024x1024", "3:2": "1536x1024", "2:3": "1024x1536" };

const typeOf = (bytes: Buffer) => (bytes[0] === 0x89 && bytes[1] === 0x50 ? "png" : bytes[0] === 0xff && bytes[1] === 0xd8 ? "jpg" : bytes.subarray(8, 12).toString() === "WEBP" ? "webp" : undefined);

/** `<id> image`: a picture from a custom provider's OpenAI-compatible Images API. */
export function imageEntry(provider: CustomProvider, key: () => string | undefined): Entry {
  const [first, ...rest] = provider.models.map((id) => Type.Literal(id));
  return defineEntry({
    name: `${provider.id.replaceAll("-", "_")}_image`,
    command: [provider.id, "image"],
    summary: `Make a picture with ${provider.name}, a provider you added`,
    description: `Calls ${provider.url}/images/generations, an OpenAI-compatible Images API, with your key for it; what it costs is up to ${provider.name}. Saves the picture in the project's .ohmygame/media/${provider.id}/.`,
    risk: "paid",
    scope: "project",
    provides: "image",
    positional: ["prompt"],
    input: Type.Object({
      prompt: Type.String({ minLength: 1, description: "What to draw" }),
      model: rest.length ? Type.Union([first!, ...rest], { default: provider.models[0] }) : Type.Optional(first!),
      aspectRatio: Type.Optional(Type.Union(Object.keys(SIZES).map((ratio) => Type.Literal(ratio)), { description: "1:1 when left out" })),
    }),
    async run(input, context) {
      const root = await projectRoot(context.cwd ?? process.cwd());
      const model = (input.model as string | undefined) ?? provider.models[0]!;
      const secret = key();
      context.progress(`${provider.name} is drawing`);
      const response = await netFetch(`${provider.url.replace(/\/+$/, "")}/images/generations`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(secret ? { authorization: `Bearer ${secret}` } : {}) },
        body: JSON.stringify({ model, prompt: input.prompt, n: 1, size: SIZES[input.aspectRatio ?? "1:1"] }),
        signal: context.signal,
      });
      const body = (await response.json().catch(() => ({}))) as { data?: { b64_json?: string; url?: string }[]; error?: { message?: string } };
      if (!response.ok) {
        if (response.status === 401) throw new EngineError("auth_required", `${provider.name} turned the key down`, { next: `omg provider key ${provider.id} <key>` });
        throw new EngineError("failed", `${provider.name} HTTP ${response.status}: ${String(body.error?.message ?? "request failed").slice(0, 500)}`);
      }
      const picture = body.data?.[0];
      let bytes: Buffer | undefined;
      if (picture?.b64_json) bytes = Buffer.from(picture.b64_json, "base64");
      else if (picture?.url) {
        const download = await netFetch(picture.url, { signal: context.signal });
        if (download.ok) bytes = Buffer.from(await download.arrayBuffer());
      }
      const type = bytes && typeOf(bytes);
      if (!bytes || !type) throw new EngineError("failed", `${provider.name} returned no picture`);
      const file = path.join(root, ".ohmygame", "media", provider.id, `${model.replace(/[^\w.-]+/g, "-")}-${createHash("sha256").update(bytes).digest("hex").slice(0, 10)}.${type}`);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, bytes);
      return { text: `Drew it with ${provider.name} ${model}:`, data: { model }, files: [file] };
    },
  });
}
