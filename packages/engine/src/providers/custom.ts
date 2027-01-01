// Custom providers and provider settings: custom services (by address and default protocol), per-model usages
// (language / image / video) and capability overrides, built-in provider Base URL overrides, disabled providers,
// and hidden models. Kept in <home>/providers.json; custom language models and Base URL overrides are written
// into Pi's models.json (keys named as variables there, given through Pi's environment).
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { EngineError } from "../core/errors.ts";
import { netFetch } from "../core/network.ts";
import { readStored, refuseUnreadable, stringsOf, type Stored, writeStored } from "../core/stored.ts";
import {
  CHAT_ENDPOINT_TYPE_TO_API,
  IMAGE_ENDPOINT_TYPES,
  UNSUPPORTED_NON_CHAT_ENDPOINT_TYPES,
  VIDEO_ENDPOINT_TYPES,
} from "./endpoint-types.ts";
import type { PiBuiltinModelCompat, PiThinkingLevelMap } from "./pi-runtime.ts";

/** Language model wire APIs Pi speaks for custom providers. */
export const CUSTOM_LANGUAGE_APIS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"] as const;
export type CustomLanguageApi = (typeof CUSTOM_LANGUAGE_APIS)[number];

/** All custom provider APIs: four for language models (Pi's names), plus legacy `openai-images` for image-only CLI/migrations. */
export const CUSTOM_APIS = [...CUSTOM_LANGUAGE_APIS, "openai-images"] as const;
export type CustomApi = (typeof CUSTOM_APIS)[number];

/** Image generation protocols a custom provider model may speak. */
export const CUSTOM_IMAGE_PROTOCOLS = ["openai-images", "gemini-generate-content", "openrouter-images", "openai-chat-images"] as const;
export type CustomImageProtocol = (typeof CUSTOM_IMAGE_PROTOCOLS)[number];

/** Video generation protocols a custom provider model may speak. */
export const CUSTOM_VIDEO_PROTOCOLS = ["openrouter-videos", "seedance"] as const;
export type CustomVideoProtocol = (typeof CUSTOM_VIDEO_PROTOCOLS)[number];

/** Authentication modes for a custom provider. */
export const CUSTOM_AUTH_MODES = ["api_key", "none"] as const;
export type CustomAuthMode = (typeof CUSTOM_AUTH_MODES)[number];

/** Local service presets shown as one-click setup rows in Settings › Providers. */
export const CUSTOM_PRESETS = ["ollama", "lmstudio"] as const;
export type CustomPreset = (typeof CUSTOM_PRESETS)[number];

/** Standard aspect ratios and resolutions supported by custom media models. */
export const CUSTOM_IMAGE_ASPECT_RATIOS = ["1:1", "3:2", "2:3", "4:3", "3:4", "4:5", "5:4", "16:9", "9:16", "21:9"] as const;
export const CUSTOM_IMAGE_RESOLUTIONS = ["1K", "2K", "4K"] as const;
export const CUSTOM_VIDEO_ASPECT_RATIOS = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] as const;
export const CUSTOM_VIDEO_RESOLUTIONS = ["480p", "720p", "1080p", "4K"] as const;

/** Pi's thinking levels, least to greatest. */
export const CUSTOM_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
type CustomThinkingLevel = (typeof CUSTOM_THINKING_LEVELS)[number];

/** Pi's OpenAI-completions thinking parameter formats (when omitted, Pi auto-detects from the provider URL). */
export const CUSTOM_THINKING_FORMATS = ["openai", "openrouter", "deepseek", "qwen", "qwen-chat-template", "zai", "together"] as const;
type CustomThinkingFormat = (typeof CUSTOM_THINKING_FORMATS)[number];

const LANGUAGE_API_SET = new Set<string>(CUSTOM_LANGUAGE_APIS);
const IMAGE_PROTOCOL_SET = new Set<string>(CUSTOM_IMAGE_PROTOCOLS);
const VIDEO_PROTOCOL_SET = new Set<string>(CUSTOM_VIDEO_PROTOCOLS);
const IMAGE_RATIO_SET = new Set<string>(CUSTOM_IMAGE_ASPECT_RATIOS);
const IMAGE_RES_SET = new Set<string>(CUSTOM_IMAGE_RESOLUTIONS);
const VIDEO_RATIO_SET = new Set<string>(CUSTOM_VIDEO_ASPECT_RATIOS);
const VIDEO_RES_SET = new Set<string>(CUSTOM_VIDEO_RESOLUTIONS);
const FORMAT_SET = new Set<string>(CUSTOM_THINKING_FORMATS);
const STANDARD_THINKING_LEVELS = new Set<CustomThinkingLevel>(["off", "minimal", "low", "medium", "high"]);

const own = <T>(record: Record<string, T> | undefined, key: string): T | undefined =>
  record && Object.hasOwn(record, key) ? record[key] : undefined;

export interface CustomImageUsage {
  protocol: CustomImageProtocol;
  /** Optional Base URL override for this image model (defaults to the provider's Base URL). */
  baseUrl?: string;
  /** Optional supported aspect ratios (defaults to protocol defaults when omitted). */
  aspectRatios?: string[];
  /** Optional supported resolutions (defaults to protocol defaults when omitted). */
  resolutions?: string[];
  /** Maximum reference pictures (0 disables reference pictures; defaults to 8 when omitted). */
  maxReferenceImages?: number;
}

export interface CustomVideoUsage {
  protocol: CustomVideoProtocol;
  /** Optional Base URL override for this video model (defaults to the provider's Base URL). */
  baseUrl?: string;
  /** Optional supported aspect ratios. */
  aspectRatios?: string[];
  /** Optional supported resolutions. */
  resolutions?: string[];
  /** Optional supported durations in seconds. */
  durations?: number[];
  /** Maximum reference pictures (0 disables reference pictures; defaults to 4 when omitted). */
  maxReferenceImages?: number;
  /** Preferred reference image mode (`frame` for first/last frame, `reference` for style/subject references). */
  referenceMode?: "frame" | "reference";
}

export interface CustomModelUsages {
  language?: true;
  image?: CustomImageUsage;
  video?: CustomVideoUsage;
}

export interface CustomModelConfig {
  /** Optional display name shown in pickers. */
  name?: string;
  /** Optional per-model language wire API override (when different from the provider's default `api`). */
  api?: CustomLanguageApi;
  /** Optional per-model language Base URL override (e.g. when a relay's Anthropic endpoint omits `/v1`). */
  baseUrl?: string;
  /** Per-model usages (language / image / video). Omitted means the provider's default usage; `{}` means unassigned ("needs a use"). */
  usages?: CustomModelUsages;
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
  /** Authentication mode (`api_key` or `none`). Omitted falls back to whether a key is stored. */
  auth?: CustomAuthMode;
  /** Optional local service preset tag (`ollama` or `lmstudio`). */
  preset?: CustomPreset;
  models: string[];
  /** Subset of `models` discovered from `/models`; delisted entries are pruned on `--refresh`, while other models stay manual. */
  discoveredModels?: string[];
  /** Optional per-model usage and capability overrides. */
  modelConfigs?: Record<string, CustomModelConfig>;
}

export interface BuiltInExtraModels {
  models: string[];
  modelConfigs?: Record<string, CustomModelConfig>;
}

interface ProvidersState {
  custom: CustomProvider[];
  /** Built-in provider id -> custom Base URL override (for Pi language providers). */
  urls: Record<string, string>;
  /** Built-in language provider id -> user-added extra models synced into Pi's models.json. */
  extraModels: Record<string, BuiltInExtraModels>;
  /** Disabled provider ids (built-in, plugin, or custom): keys and models stay kept, not offered to agents/gen. */
  disabled: string[];
  /** Model ids hidden from pickers (`<owner>/<model>`), still shown in Settings › Providers to turn back on. */
  hiddenModels: string[];
  /** Stable installation identifier sent to OAuth flows that identify the host (e.g. OpenAI ChatGPT sign-in). */
  deviceId?: string;
}

type CustomUsageKind = "language" | "image" | "video";

const FILE = "providers.json";
/** Pi's own providers: a custom one by the same name would replace Pi's. */
const PI_PROVIDERS = new Set(
  "amazon-bedrock ant-ling anthropic azure baseten cerebras cloudflare-ai-gateway cloudflare-workers-ai deepseek fireworks github-copilot google-ai-ultra google-vertex google groq huggingface kimi-coding meta minimax-cn minimax mistral moonshotai-cn moonshotai nvidia openai-codex openai opencode-go opencode openrouter qwen-token-plan-cn qwen-token-plan-individual-cn qwen-token-plan-individual qwen-token-plan radius together typesafe vercel-ai-gateway xai xiaomi-token-plan-ams xiaomi-token-plan-cn xiaomi-token-plan-sgp xiaomi zai-coding-cn zai".split(
    " ",
  ),
);

export const isImageApi = (api: CustomApi) => api === "openai-images";

/** The variable Pi reads a custom provider's key from. */
export const keyVariable = (id: string) => `OMG_PROVIDER_KEY_${id.toUpperCase().replaceAll("-", "_")}`;

const EMPTY_STATE: ProvidersState = { custom: [], urls: {}, extraModels: {}, disabled: [], hiddenModels: [] };

const positiveInt = (value: unknown, min: number, max: number): number | undefined => {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const rounded = Math.round(value);
  return rounded >= min && rounded <= max ? rounded : undefined;
};

/** Whether two URLs share the same scheme, host, and port. */
export function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/** Validates an http(s) Base URL and refuses embedded credentials, query strings, or fragments. */
export function cleanBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new EngineError("invalid_input", "Base URL must be a valid http:// or https:// address.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new EngineError("invalid_input", "Base URL must start with http:// or https://.");
  if (parsed.username || parsed.password) throw new EngineError("invalid_input", "Base URL must not include a username or password.");
  if (parsed.search || parsed.hash) throw new EngineError("invalid_input", "Base URL must not include a query string or fragment.");
  return trimmed;
}

const ACCIDENTAL_ENDPOINT_SUFFIX = /\/(?:chat\/completions|responses|messages|images\/generations|images\/edits|videos|models)$/i;

/** Strips accidental full-endpoint suffixes people paste from docs (e.g. `.../v1/chat/completions` → `.../v1`). */
export function normalizeUserBaseUrl(raw: string): { url: string; normalized: boolean } {
  const cleaned = cleanBaseUrl(raw);
  const parsed = new URL(cleaned);
  const strippedPath = parsed.pathname.replace(ACCIDENTAL_ENDPOINT_SUFFIX, "").replace(/\/+$/, "");
  if (strippedPath !== parsed.pathname.replace(/\/+$/, "")) {
    parsed.pathname = strippedPath || "/";
    return { url: parsed.toString().replace(/\/+$/, ""), normalized: true };
  }
  return { url: cleaned, normalized: false };
}

function optionalBaseUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    return cleanBaseUrl(value);
  } catch {
    return undefined;
  }
}

function cleanStringList(value: unknown, allowed: ReadonlySet<string>): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const kept = [...new Set(value.filter((item): item is string => typeof item === "string" && allowed.has(item)))];
  return kept.length ? kept : undefined;
}

function cleanDurations(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const kept = [...new Set(value.map((item) => positiveInt(item, 1, 60)).filter((item): item is number => item !== undefined))].sort((a, b) => a - b);
  return kept.length ? kept : undefined;
}

function resolveMediaProtocol<T extends string>(raw: unknown, allowed: ReadonlySet<string>, fallback: T): { protocol: T; unknown: boolean } | undefined {
  if (raw === undefined) return { protocol: fallback, unknown: false };
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return { protocol: trimmed as T, unknown: !allowed.has(trimmed) };
}

function cleanImageUsage(raw: unknown, preserveUnknown = false): CustomImageUsage | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const resolved = resolveMediaProtocol<CustomImageProtocol>(value.protocol, IMAGE_PROTOCOL_SET, "openai-images");
  if (!resolved) return undefined;
  if (resolved.unknown) {
    return preserveUnknown ? ({ ...(value as unknown as CustomImageUsage), protocol: resolved.protocol }) : undefined;
  }
  const protocol = resolved.protocol;
  const baseUrl = optionalBaseUrl(value.baseUrl);
  const aspectRatios = cleanStringList(value.aspectRatios, IMAGE_RATIO_SET);
  const resolutions = cleanStringList(value.resolutions, IMAGE_RES_SET);
  const maxReferenceImages = positiveInt(value.maxReferenceImages, 0, 16);
  return {
    protocol,
    ...(baseUrl ? { baseUrl } : {}),
    ...(aspectRatios ? { aspectRatios } : {}),
    ...(resolutions ? { resolutions } : {}),
    ...(maxReferenceImages !== undefined ? { maxReferenceImages } : {}),
  };
}

function cleanVideoUsage(raw: unknown, preserveUnknown = false): CustomVideoUsage | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const resolved = resolveMediaProtocol<CustomVideoProtocol>(value.protocol, VIDEO_PROTOCOL_SET, "openrouter-videos");
  if (!resolved) return undefined;
  if (resolved.unknown) {
    return preserveUnknown ? ({ ...(value as unknown as CustomVideoUsage), protocol: resolved.protocol }) : undefined;
  }
  const protocol = resolved.protocol;
  const baseUrl = optionalBaseUrl(value.baseUrl);
  const aspectRatios = cleanStringList(value.aspectRatios, VIDEO_RATIO_SET);
  const resolutions = cleanStringList(value.resolutions, VIDEO_RES_SET);
  const durations = cleanDurations(value.durations);
  const maxReferenceImages = positiveInt(value.maxReferenceImages, 0, 16);
  const referenceMode = value.referenceMode === "frame" || value.referenceMode === "reference" ? value.referenceMode : undefined;
  return {
    protocol,
    ...(baseUrl ? { baseUrl } : {}),
    ...(aspectRatios ? { aspectRatios } : {}),
    ...(resolutions ? { resolutions } : {}),
    ...(durations ? { durations } : {}),
    ...(maxReferenceImages !== undefined ? { maxReferenceImages } : {}),
    ...(referenceMode ? { referenceMode } : {}),
  };
}

function isDefaultUsages(usages: CustomModelUsages, providerApi?: CustomApi): boolean {
  if (!providerApi) return false;
  if (isImageApi(providerApi)) {
    return (
      !usages.language &&
      !usages.video &&
      Boolean(usages.image) &&
      usages.image!.protocol === "openai-images" &&
      !usages.image!.baseUrl &&
      !usages.image!.aspectRatios &&
      !usages.image!.resolutions &&
      usages.image!.maxReferenceImages === undefined
    );
  }
  return usages.language === true && !usages.image && !usages.video;
}

/** Effective usages for a model on a custom provider (`undefined` usages inherits the provider's default; `{}` means unassigned). */
export function effectiveUsages(providerApi: CustomApi, config?: CustomModelConfig): CustomModelUsages {
  if (config?.usages !== undefined) return config.usages;
  return isImageApi(providerApi) ? { image: { protocol: "openai-images" } } : { language: true };
}

/** Active kinds of one model (`language`, `image`, `video`). Empty means unassigned ("needs a use"). */
function modelKinds(providerApi: CustomApi, config?: CustomModelConfig): CustomUsageKind[] {
  const usages = effectiveUsages(providerApi, config);
  const kinds: CustomUsageKind[] = [];
  if (usages.language) kinds.push("language");
  if (usages.image && IMAGE_PROTOCOL_SET.has(usages.image.protocol)) kinds.push("image");
  if (usages.video && VIDEO_PROTOCOL_SET.has(usages.video.protocol)) kinds.push("video");
  return kinds;
}

/** Aggregated kinds offered by a custom provider across all of its models. */
export function providerKinds(provider: Pick<CustomProvider, "api" | "models" | "modelConfigs">): CustomUsageKind[] {
  const found = new Set<CustomUsageKind>();
  for (const id of provider.models) {
    for (const kind of modelKinds(provider.api, own(provider.modelConfigs, id))) found.add(kind);
  }
  const ordered = (["language", "image", "video"] as const).filter((kind) => found.has(kind));
  return ordered.length ? ordered : [isImageApi(provider.api) ? "image" : "language"];
}

/** Language model IDs on a custom provider (synced into Pi's `models.json`). */
export function providerLanguageModels(provider: Pick<CustomProvider, "api" | "models" | "modelConfigs">): string[] {
  return provider.models.filter((id) => Boolean(effectiveUsages(provider.api, own(provider.modelConfigs, id)).language));
}

/** Image model specs on a custom provider (registered as `<id> image` in the catalog). */
export function providerImageModels(provider: Pick<CustomProvider, "api" | "models" | "modelConfigs">): { id: string; name?: string; usage: CustomImageUsage }[] {
  const list: { id: string; name?: string; usage: CustomImageUsage }[] = [];
  for (const id of provider.models) {
    const config = own(provider.modelConfigs, id);
    const usage = effectiveUsages(provider.api, config).image;
    if (usage && IMAGE_PROTOCOL_SET.has(usage.protocol)) list.push({ id, ...(config?.name ? { name: config.name } : {}), usage });
  }
  return list;
}

/** Video model specs on a custom provider (registered as `<id> video` in the catalog). */
export function providerVideoModels(provider: Pick<CustomProvider, "api" | "models" | "modelConfigs">): { id: string; name?: string; usage: CustomVideoUsage }[] {
  const list: { id: string; name?: string; usage: CustomVideoUsage }[] = [];
  for (const id of provider.models) {
    const config = own(provider.modelConfigs, id);
    const usage = effectiveUsages(provider.api, config).video;
    if (usage && VIDEO_PROTOCOL_SET.has(usage.protocol)) list.push({ id, ...(config?.name ? { name: config.name } : {}), usage });
  }
  return list;
}

/** Sanitizes a per-model override object; returns undefined when empty. */
export function cleanModelConfig(raw: unknown, api?: CustomApi, options?: { preserveUnknownProtocols?: boolean }): CustomModelConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const preserveUnknown = Boolean(options?.preserveUnknownProtocols);
  const out: CustomModelConfig = {};
  if (typeof value.name === "string" && value.name.trim()) out.name = value.name.trim().slice(0, 80);

  let explicitUsages: CustomModelUsages | undefined;
  if (value.usages && typeof value.usages === "object" && !Array.isArray(value.usages)) {
    const rawUsages = value.usages as Record<string, unknown>;
    const cleaned: CustomModelUsages = {};
    if (rawUsages.language === true) cleaned.language = true;
    const image = cleanImageUsage(rawUsages.image, preserveUnknown);
    if (image) cleaned.image = image;
    const video = cleanVideoUsage(rawUsages.video, preserveUnknown);
    if (video) cleaned.video = video;
    explicitUsages = cleaned;
    if (!isDefaultUsages(cleaned, api)) out.usages = cleaned;
  }

  const hasLanguage = explicitUsages !== undefined ? Boolean(explicitUsages.language) : !api || !isImageApi(api);
  if (hasLanguage) {
    const modelApi = typeof value.api === "string" && LANGUAGE_API_SET.has(value.api) ? (value.api as CustomLanguageApi) : undefined;
    if (modelApi && modelApi !== api) out.api = modelApi;
    const baseUrl = optionalBaseUrl(value.baseUrl);
    if (baseUrl) out.baseUrl = baseUrl;
    const effectiveLangApi = modelApi ?? (api && !isImageApi(api) ? api : undefined);
    if (typeof value.reasoning === "boolean") out.reasoning = value.reasoning;
    const rawLevels = value.thinkingLevels;
    const pickedLevels = Array.isArray(rawLevels) ? CUSTOM_THINKING_LEVELS.filter((level) => rawLevels.includes(level)) : [];
    const validFormat =
      (!effectiveLangApi || effectiveLangApi === "openai-completions") && typeof value.thinkingFormat === "string" && FORMAT_SET.has(value.thinkingFormat)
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
  }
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

/** Keeps only non-empty model configs belonging to `models`. */
export function pruneModelConfigs(
  models: readonly string[],
  api?: CustomApi,
  configs?: Record<string, CustomModelConfig>,
  options?: { preserveUnknownProtocols?: boolean },
): Record<string, CustomModelConfig> | undefined {
  if (!configs) return undefined;
  const allowed = new Set(models);
  const kept: [string, CustomModelConfig][] = [];
  for (const [id, raw] of Object.entries(configs)) {
    if (!allowed.has(id)) continue;
    const clean = cleanModelConfig(raw, api, options);
    if (clean) kept.push([id, clean]);
  }
  return kept.length ? Object.fromEntries(kept) : undefined;
}

/** Best-effort default capabilities for well-known language model families routed through custom proxies/relays. */
export function inferModelConfig(id: string): CustomModelConfig | undefined {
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
  if (/^gemini-(?:2\.5|3|4)(?:[.-]|$)/.test(bare)) {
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

/** Returns true when `url`'s parsed hostname equals `domain` or is a subdomain of `domain`. */
export function matchesHostDomain(url: string | undefined, domain: string): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === domain || host.endsWith(`.${domain}`);
  } catch {
    return false;
  }
}

const isOpenRouterUrl = (url?: string) => matchesHostDomain(url, "openrouter.ai");
const isVolcengineUrl = (url?: string) =>
  matchesHostDomain(url, "volces.com") || matchesHostDomain(url, "volcengine.com") || matchesHostDomain(url, "bytepluses.com");

function defaultImageProtocolFor(url?: string, api?: CustomApi): CustomImageProtocol {
  if (api === "google-generative-ai") return "gemini-generate-content";
  if (isOpenRouterUrl(url)) return "openrouter-images";
  return "openai-images";
}

function defaultVideoProtocolFor(url?: string): CustomVideoProtocol {
  return isVolcengineUrl(url) ? "seedance" : "openrouter-videos";
}

/** Detects known image generation model IDs and chooses the best-fit wire protocol. */
function detectImageProtocol(id: string, url?: string, api?: CustomApi): CustomImageProtocol | undefined {
  const lower = id.toLowerCase();
  const bare = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
  if (/^(?:gpt-image|dall-e)(?:[.-]|$)/.test(bare)) {
    return isOpenRouterUrl(url) ? "openrouter-images" : "openai-images";
  }
  if (/^(?:gpt-4o-image|chatgpt-image)(?:[.-]|$)/.test(bare)) {
    return isOpenRouterUrl(url) ? "openrouter-images" : "openai-chat-images";
  }
  if (/^gemini-[\w.-]*-image(?:[.-]|$)/.test(bare) || /(?:^|[/_.-])nano-banana(?:[.-]|$)/.test(lower)) {
    return isOpenRouterUrl(url) ? "openrouter-images" : "gemini-generate-content";
  }
  if (
    /(?:^|[/_.:-])(?:imagen|flux|sdxl|stable-diffusion|kolors|qwen-image|seedream|ideogram|recraft|cogview|midjourney|mj|t2i|text-to-image|image-gen)(?=$|[\d/_.:-])/.test(
      lower,
    )
  ) {
    return defaultImageProtocolFor(url, api);
  }
  return undefined;
}

/** Detects known video generation model IDs and chooses the best-fit wire protocol. */
function detectVideoProtocol(id: string, url?: string): CustomVideoProtocol | undefined {
  const lower = id.toLowerCase();
  if (/(?:^|[/_.:-])seedance(?=$|[\d/_.:-])/.test(lower)) {
    return isOpenRouterUrl(url) ? "openrouter-videos" : "seedance";
  }
  if (
    /(?:^|[/_.:-])(?:veo|sora|kling|runway|luma-ray|hailuo|minimax-video|cogvideo|cogvideox|vidu|pixverse|wan2|t2v|i2v|text-to-video|image-to-video|video-gen)(?=$|[\d/_.:-])/.test(
      lower,
    )
  ) {
    return defaultVideoProtocolFor(url);
  }
  return undefined;
}

/**
 * Whether a model ID names an embedding, reranking, speech, transcription, realtime, or moderation model
 * that cannot be used directly for chat, image, or video generation.
 */
function namedNotForChat(id: string): boolean {
  return /(?:^|[/_.:-])(?:(?:embed|embedding|embeddings|rerank|reranker|bge|tts|stt|asr|whisper|transcribe|transcription|moderation|realtime|audio-preview|seed-audio|stable-audio)(?=$|[\d/_.:-])|sensevoice|cosyvoice|fish-speech)/i.test(
    id,
  );
}

/** Canonical models.dev providers preferred when resolving a bare model id without an explicit provider hint. */
const MODELS_DEV_PREFERRED = ["openai", "anthropic", "google", "deepseek", "xai", "mistral", "moonshotai", "minimax", "openrouter"];
const MODELS_DEV_TTL_MS = 6 * 60 * 60 * 1000;
const MODELS_DEV_RETRY_MS = 60 * 1000;
const MODELS_DEV_FOREGROUND_TIMEOUT_MS = 4_000;
const MODELS_DEV_FETCH_TIMEOUT_MS = 10_000;
const MODELS_DEV_DEFAULT_URL = "https://models.dev/api.json";

type ModelsDevCatalog = Record<string, { models?: Record<string, Record<string, unknown>> }>;
const modelsDevCache = new Map<string, { at: number; data: ModelsDevCatalog }>();
const modelsDevFailedAt = new Map<string, number>();
const modelsDevInFlight = new Map<string, Promise<ModelsDevCatalog | undefined>>();

/** Projects raw models.dev API JSON down to the 5 fields OhMyGame reads so the 6-hour cache doesn't pin full raw metadata. */
function compactModelsDev(raw: ModelsDevCatalog): ModelsDevCatalog {
  const compact: ModelsDevCatalog = {};
  for (const [providerId, provider] of Object.entries(raw)) {
    const models = provider?.models;
    if (!models || typeof models !== "object" || Array.isArray(models)) continue;
    const kept: Record<string, Record<string, unknown>> = {};
    for (const [modelId, entry] of Object.entries(models)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const pruned: Record<string, unknown> = {};
      if (typeof entry.name === "string") pruned.name = entry.name;
      if (typeof entry.reasoning === "boolean") pruned.reasoning = entry.reasoning;
      if (entry.modalities && typeof entry.modalities === "object") {
        const mod = entry.modalities as Record<string, unknown>;
        pruned.modalities = {
          ...(Array.isArray(mod.input) ? { input: mod.input } : {}),
          ...(Array.isArray(mod.output) ? { output: mod.output } : {}),
        };
      }
      if (entry.limit && typeof entry.limit === "object") {
        const lim = entry.limit as Record<string, unknown>;
        pruned.limit = {
          ...(typeof lim.context === "number" ? { context: lim.context } : {}),
          ...(typeof lim.output === "number" ? { output: lim.output } : {}),
        };
      }
      if (entry.cost && typeof entry.cost === "object") {
        const cost = entry.cost as Record<string, unknown>;
        pruned.cost = {
          ...(typeof cost.input === "number" ? { input: cost.input } : {}),
          ...(typeof cost.output === "number" ? { output: cost.output } : {}),
          ...(typeof cost.cache_read === "number" ? { cache_read: cost.cache_read } : {}),
          ...(typeof cost.cache_write === "number" ? { cache_write: cost.cache_write } : {}),
        };
      }
      kept[modelId] = pruned;
    }
    compact[providerId] = { models: kept };
  }
  return compact;
}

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
          signal: AbortSignal.timeout(MODELS_DEV_FETCH_TIMEOUT_MS),
        });
        if (!response.ok) {
          modelsDevFailedAt.set(url, Date.now());
          return cached?.data;
        }
        const raw = (await response.json()) as ModelsDevCatalog;
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          modelsDevFailedAt.set(url, Date.now());
          return cached?.data;
        }
        const data = compactModelsDev(raw);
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
  const callerSignal = signal ?? AbortSignal.timeout(MODELS_DEV_FOREGROUND_TIMEOUT_MS);
  return new Promise<ModelsDevCatalog | undefined>((resolve) => {
    const onAbort = () => resolve(cached?.data);
    callerSignal.addEventListener("abort", onAbort, { once: true });
    void pending.then((data) => {
      callerSignal.removeEventListener("abort", onAbort);
      resolve(data);
    });
  });
}

function modelsDevEntryToConfig(raw: Record<string, unknown>, id: string, api: CustomApi, url?: string): CustomModelConfig | undefined {
  const out: CustomModelConfig = {};
  if (typeof raw.name === "string" && raw.name.trim() && raw.name.trim() !== id) out.name = raw.name.trim();
  if (typeof raw.reasoning === "boolean") out.reasoning = raw.reasoning;
  const modalities = raw.modalities && typeof raw.modalities === "object" ? (raw.modalities as Record<string, unknown>) : undefined;
  if (Array.isArray(modalities?.input)) {
    const inputs = modalities.input.filter((item): item is string => typeof item === "string");
    if (inputs.length) out.vision = inputs.includes("image");
  }
  if (Array.isArray(modalities?.output)) {
    const outputs = modalities.output.filter((item): item is string => typeof item === "string").map((item) => item.toLowerCase());
    if (outputs.length && !(outputs.length === 1 && outputs[0] === "text")) {
      const usages: CustomModelUsages = {};
      if (outputs.includes("text")) usages.language = true;
      if (outputs.includes("image")) usages.image = { protocol: detectImageProtocol(id, url, api) ?? defaultImageProtocolFor(url, api) };
      if (outputs.includes("video")) usages.video = { protocol: detectVideoProtocol(id, url) ?? defaultVideoProtocolFor(url) };
      out.usages = usages;
    }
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
  const mappedHint =
    providerHint === "moonshot" || providerHint === "moonshotai-cn"
      ? "moonshotai"
      : providerHint === "minimax-cn"
        ? "minimax"
        : providerHint;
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
 * Looks up real model capabilities (name, usages, reasoning, vision, context/output limits) from models.dev for
 * newly added models. Best-effort: returns `{}` offline or on timeout so model addition never blocks on external network access.
 */
export async function lookupModelsDev(
  ids: readonly string[],
  api: CustomApi,
  providerHint?: string,
  signal?: AbortSignal,
  url?: string,
): Promise<Record<string, CustomModelConfig>> {
  if (!ids.length) return {};
  const catalog = await fetchModelsDev(signal);
  if (!catalog) return {};
  const searchOrder = modelsDevSearchOrder(catalog, providerHint);
  const found: Record<string, CustomModelConfig> = {};
  for (const id of ids) {
    const raw = findModelsDevEntry(catalog, id, searchOrder);
    if (!raw) continue;
    const config = modelsDevEntryToConfig(raw, id, api, url);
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

/**
 * Combines endpoint-discovered metadata with `models.dev` catalog enrichment while preserving
 * authoritative endpoint classification precedence (`classified` prevents catalog usages from overriding
 * a compacted default language usage).
 */
export function combineDiscoveredWithCatalog(
  api: CustomApi,
  fromEndpoint: CustomModelConfig | undefined,
  fromCatalog: CustomModelConfig | undefined,
  classified: boolean,
  options?: { materializeExplicitLanguage?: boolean },
): CustomModelConfig | undefined {
  const catalogBase = classified && fromCatalog ? (({ usages: _ignored, ...rest }) => rest)(fromCatalog) : fromCatalog;
  const usages = classified ? fromEndpoint?.usages : (fromEndpoint?.usages ?? fromCatalog?.usages);
  const combined =
    catalogBase || fromEndpoint
      ? cleanModelConfig({ ...catalogBase, ...fromEndpoint, ...(usages !== undefined ? { usages } : {}) }, api)
      : undefined;
  if (options?.materializeExplicitLanguage && classified && fromEndpoint?.usages === undefined && !isImageApi(api)) {
    return { ...combined, usages: { language: true } };
  }
  return combined;
}

/** Merges inferred defaults, models.dev metadata, endpoint metadata, and existing user config (existing models keep their current config untouched). */
export function mergeModelConfigs(
  models: readonly string[],
  api: CustomApi,
  discovered: Record<string, CustomModelConfig> = {},
  existing: Record<string, CustomModelConfig> = {},
  knownModels?: ReadonlySet<string>,
  catalog: Record<string, CustomModelConfig> = {},
  url?: string,
  classifiedIds?: ReadonlySet<string>,
): Record<string, CustomModelConfig> | undefined {
  const entries: [string, CustomModelConfig][] = [];
  for (const id of models) {
    if (knownModels?.has(id)) {
      const kept = cleanModelConfig(own(existing, id), api, { preserveUnknownProtocols: true });
      if (kept) entries.push([id, kept]);
      continue;
    }
    const user = own(existing, id);
    const fromEndpoint = own(discovered, id);
    const fromCatalog = own(catalog, id);
    const endpointClassified = Boolean(classifiedIds?.has(id) || fromEndpoint?.usages !== undefined);
    const base = combineDiscoveredWithCatalog(api, fromEndpoint, fromCatalog, endpointClassified);
    let mergedUsages = user?.usages ?? (endpointClassified ? fromEndpoint?.usages : base?.usages);
    if (mergedUsages === undefined && !endpointClassified && url && !isImageApi(api)) {
      const imageProtocol = detectImageProtocol(id, url, api);
      if (imageProtocol) {
        mergedUsages = { image: { protocol: imageProtocol } };
      } else {
        const videoProtocol = detectVideoProtocol(id, url);
        if (videoProtocol) mergedUsages = { video: { protocol: videoProtocol } };
      }
    }
    const isLanguage = mergedUsages !== undefined ? Boolean(mergedUsages.language) : !isImageApi(api);
    const inferred = !isLanguage || user || fromCatalog ? undefined : inferModelConfig(id);
    const combined = cleanModelConfig(
      {
        ...inferred,
        ...base,
        ...user,
        ...(mergedUsages !== undefined ? { usages: mergedUsages } : {}),
      },
      api,
    );
    if (combined) entries.push([id, combined]);
  }
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export interface PiModelWireExtras {
  /** Lossless Pi `thinkingLevelMap` preserved from built-in model metadata (ignored when `reasoning` is not true). */
  thinkingLevelMap?: PiThinkingLevelMap;
  /** Narrowly allowlisted wire-intrinsic `compat` fields (reasoning-dependent fields stripped when `reasoning` is not true). */
  compat?: PiBuiltinModelCompat;
}

/** Formats one custom language model entry for Pi's models.json. */
export function toPiModel(
  id: string,
  providerUrl: string,
  providerApi: CustomLanguageApi,
  config?: CustomModelConfig,
  extras?: PiModelWireExtras,
): Record<string, unknown> {
  const entry: Record<string, unknown> = { id };
  const effectiveApi = config?.api ?? providerApi;
  if (config) {
    if (config.api && config.api !== providerApi) entry.api = config.api;
    if (config.baseUrl) {
      entry.baseUrl = config.baseUrl;
    } else if (config.api && config.api !== providerApi) {
      // Relays typically use `/v1` for OpenAI; Anthropic SDK appends `/v1/messages` itself, and Google expects `/v1beta`.
      if (config.api === "anthropic-messages" && /\/v1$/i.test(providerUrl)) {
        entry.baseUrl = providerUrl.replace(/\/v1$/i, "");
      } else if (config.api === "google-generative-ai" && /\/v1$/i.test(providerUrl)) {
        entry.baseUrl = providerUrl.replace(/\/v1$/i, "/v1beta");
      }
    }
    if (config.name) entry.name = config.name;
    if (config.reasoning !== undefined) entry.reasoning = config.reasoning;
    if (config.reasoning) {
      if (config.thinkingLevels?.length) {
        const allowed = new Set<CustomThinkingLevel>(config.thinkingLevels);
        const map: Record<string, string | null> = {};
        for (const level of CUSTOM_THINKING_LEVELS) {
          if (STANDARD_THINKING_LEVELS.has(level)) {
            // Leave allowed standard levels unset so Pi keeps each wire API's native mapping (e.g. "none" for OpenAI Responses off).
            if (!allowed.has(level)) map[level] = null;
          } else if (allowed.has(level)) {
            // Google's SDK thinking enum stops at XHIGH; map `max` to "xhigh" there so it never throws locally.
            map[level] = level === "max" && effectiveApi === "google-generative-ai" ? "xhigh" : level;
          }
        }
        if (Object.keys(map).length) entry.thinkingLevelMap = map;
      } else if (extras?.thinkingLevelMap && Object.keys(extras.thinkingLevelMap).length) {
        const map: Record<string, string | null> = { ...extras.thinkingLevelMap };
        if (effectiveApi === "google-generative-ai" && map.max === "max") map.max = "xhigh";
        entry.thinkingLevelMap = map;
      }
    }
    if (config.vision !== undefined) entry.input = config.vision ? ["text", "image"] : ["text"];
    if (config.contextWindow !== undefined) entry.contextWindow = config.contextWindow;
    if (config.maxTokens !== undefined) entry.maxTokens = config.maxTokens;
  }
  const reasoningEnabled = config?.reasoning === true;
  // Third-party OpenAI-compatible Chat Completions endpoints often reject OpenAI's `developer` role (#953).
  if (effectiveApi === "openai-completions") {
    const compat: Record<string, unknown> = { supportsDeveloperRole: false };
    if (extras?.compat?.maxTokensField) compat.maxTokensField = extras.compat.maxTokensField;
    if (reasoningEnabled) {
      const thinkingFormat = config?.thinkingFormat ?? extras?.compat?.thinkingFormat;
      if (thinkingFormat) compat.thinkingFormat = thinkingFormat;
      if (extras?.compat?.supportsReasoningEffort !== undefined) compat.supportsReasoningEffort = extras.compat.supportsReasoningEffort;
      if (extras?.compat?.requiresReasoningContentOnAssistantMessages !== undefined) {
        compat.requiresReasoningContentOnAssistantMessages = extras.compat.requiresReasoningContentOnAssistantMessages;
      }
    }
    entry.compat = compat;
  } else if (effectiveApi === "anthropic-messages" && reasoningEnabled && extras?.compat?.forceAdaptiveThinking === true) {
    entry.compat = { forceAdaptiveThinking: true };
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
    const deviceId = typeof value.deviceId === "string" && value.deviceId.trim() ? value.deviceId.trim() : undefined;
    const custom = (value.custom as CustomProvider[]).map((provider) => {
      const models = Array.isArray(provider.models) ? provider.models : [];
      const discoveredModels = pruneDiscoveredModels(models, provider.discoveredModels);
      const modelConfigs = pruneModelConfigs(models, provider.api, provider.modelConfigs, { preserveUnknownProtocols: true });
      const auth = provider.auth === "api_key" || provider.auth === "none" ? provider.auth : undefined;
      const preset = provider.preset === "ollama" || provider.preset === "lmstudio" ? provider.preset : undefined;
      return {
        id: provider.id,
        name: provider.name,
        url: provider.url,
        api: provider.api,
        ...(auth ? { auth } : {}),
        ...(preset ? { preset } : {}),
        models,
        ...(discoveredModels ? { discoveredModels } : {}),
        ...(modelConfigs ? { modelConfigs } : {}),
      };
    });
    return { custom, urls, extraModels, disabled, hiddenModels, ...(deviceId ? { deviceId } : {}) };
  });

export const readProvidersState = (home: string): ProvidersState => loadState(home).value;
export const readCustom = (home: string): CustomProvider[] => readProvidersState(home).custom;
export const readDisabledProviders = (home: string): Set<string> => new Set(readProvidersState(home).disabled);
export const readHiddenModels = (home: string): Set<string> => new Set(readProvidersState(home).hiddenModels);

function writeProvidersFile(home: string, state: ProvidersState, cleanedCustom = state.custom): void {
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
    ...(state.deviceId ? { deviceId: state.deviceId } : {}),
  });
}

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
    piExtras?: Record<string, { api: CustomLanguageApi; models: string[]; modelConfigs?: Record<string, CustomModelConfig> }>;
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
    const modelConfigs = pruneModelConfigs(provider.models, provider.api, provider.modelConfigs, { preserveUnknownProtocols: true });
    return {
      id: provider.id,
      name: provider.name,
      url: provider.url,
      api: provider.api,
      ...(provider.auth ? { auth: provider.auth } : {}),
      ...(provider.preset ? { preset: provider.preset } : {}),
      models: provider.models,
      ...(discoveredModels ? { discoveredModels } : {}),
      ...(modelConfigs ? { modelConfigs } : {}),
    };
  });
  for (const provider of cleanedCustom) {
    delete providers[provider.id];
    if (disabled.has(provider.id)) continue;
    const langModels = providerLanguageModels(provider);
    if (!langModels.length) continue;
    const piApi: CustomLanguageApi = isImageApi(provider.api) ? "openai-completions" : provider.api;
    providers[provider.id] = {
      baseUrl: provider.url,
      api: piApi,
      apiKey: `$${keyVariable(provider.id)}`,
      models: langModels.map((id) => toPiModel(id, provider.url, piApi, own(provider.modelConfigs, id))),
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
      models: extra.models.map((id) => ({ ...toPiModel(id, "", extra.api, own(extra.modelConfigs, id)), api: extra.api })),
    };
  }
  writeStored(piFile, { ...models, providers });
  writeProvidersFile(home, state, cleanedCustom);
}

/** Returns the home's stable installation UUID, generating and persisting it in `providers.json` on first use. */
export function ensureProviderDeviceId(home: string): string {
  const stored = loadState(home);
  if (stored.value.deviceId) return stored.value.deviceId;
  const id = randomUUID();
  if (!stored.unreadable) {
    try {
      writeProvidersFile(home, { ...stored.value, deviceId: id });
    } catch {
      // Fall back to the in-memory id if the store cannot be written.
    }
  }
  return id;
}

/**
 * Syncs isolated `$OMG_PROVIDER_KEY_*` overrides for built-in Pi providers whose default env var is shared across
 * sibling providers (e.g. `moonshotai`/`moonshotai-cn` and `opencode`/`opencode-go`). Writes `models.json` only
 * when an entry actually changes, leaving user-authored fields and unrelated providers untouched.
 */
export function syncPiKeyRefs(home: string, activeRefs: Record<string, string>, managedPiIds: readonly string[]): void {
  const piFile = path.join(home, "pi", "models.json");
  const models = readPiModels(home);
  const providers = { ...models.providers } as Record<string, Record<string, unknown>>;
  let changed = false;
  for (const piId of managedPiIds) {
    const want = own(activeRefs, piId);
    const existing = providers[piId];
    if (want) {
      if (existing?.apiKey !== want) {
        providers[piId] = { ...existing, apiKey: want };
        changed = true;
      }
    } else if (typeof existing?.apiKey === "string" && existing.apiKey.startsWith("$OMG_PROVIDER_KEY_")) {
      const { apiKey: _removed, ...rest } = existing;
      if (Object.keys(rest).length) providers[piId] = rest;
      else delete providers[piId];
      changed = true;
    }
  }
  if (!changed) return;
  writeStored(piFile, { ...models, providers });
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
  const base =
    name
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .replace(/^(\d)/, "p$1") || "custom";
  let id = PI_PROVIDERS.has(base) || base === OHMYGAME_PROVIDER ? `${base}-custom` : base;
  for (let n = 2; taken(id); n++) id = `${base}-${n}`;
  return id;
}

const CHAT_ENDPOINTS: Partial<Record<CustomApi, string>> = {
  "openai-completions": "/chat/completions",
  "openai-responses": "/responses",
  "anthropic-messages": "/messages",
};
const NOT_CHAT_KINDS =
  /^(?:embed|embedding|embeddings|rerank|reranker|jina-rerank|tts|stt|asr|speech|transcription|text-to-speech|speech-to-text|moderation|audio|audio-gen|audio-generation|text-to-audio|sound-generation|music-generation|3d|3d-generation|text-to-3d|image-to-3d)$/;
const CHAT_KINDS = /^(?:chat|llm|text|text-generation|completion|vlm|reasoning)$/;
const IMAGE_KINDS = /^(?:image|image-gen|image-generation|text-to-image|t2i)$/;
const VIDEO_KINDS = /^(?:video|video-gen|video-generation|text-to-video|t2v|i2v)$/;

type ChatApiResolution = { kind: "compatible" } | { kind: "override"; api: CustomLanguageApi } | { kind: "incompatible" };

/**
 * Resolves how a model's advertised chat wire APIs match the provider's configured language API and URL.
 * Deterministic preference order keeps selection independent of upstream array order.
 */
function resolveCompatibleChatApi(
  providerApi: CustomLanguageApi,
  providerUrl: string,
  advertised: readonly CustomLanguageApi[],
): ChatApiResolution {
  if (!advertised.length || advertised.includes(providerApi)) return { kind: "compatible" };
  const available = new Set(advertised);
  const hasV1 = /\/v1$/i.test(providerUrl);
  const order: readonly CustomLanguageApi[] =
    providerApi === "openai-completions"
      ? ["openai-responses", "anthropic-messages", "google-generative-ai"]
      : providerApi === "openai-responses"
        ? ["openai-completions", "anthropic-messages", "google-generative-ai"]
        : ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"];
  for (const candidate of order) {
    if (!available.has(candidate)) continue;
    if (
      (candidate === "openai-completions" || candidate === "openai-responses") &&
      (providerApi === "openai-completions" || providerApi === "openai-responses" || hasV1)
    ) {
      return { kind: "override", api: candidate };
    }
    if ((candidate === "anthropic-messages" || candidate === "google-generative-ai") && hasV1) {
      return { kind: "override", api: candidate };
    }
  }
  return { kind: "incompatible" };
}

function declaredKinds(raw: Record<string, unknown>): string[] {
  const metadata = raw.metadata && typeof raw.metadata === "object" ? (raw.metadata as Record<string, unknown>) : undefined;
  const tags = Array.isArray(metadata?.tags) ? metadata.tags : Array.isArray(raw.tags) ? raw.tags : [];
  return [raw.model_type, raw.type, ...tags].flatMap((item) => (typeof item === "string" && item !== "model" ? [item.toLowerCase()] : []));
}

function supportedFlag(value: unknown): boolean | undefined {
  return value && typeof value === "object" && typeof (value as { supported?: unknown }).supported === "boolean"
    ? ((value as { supported: boolean }).supported)
    : undefined;
}

function extractThinkingLevels(raw: Record<string, unknown>, anthropicCaps?: Record<string, unknown>): CustomThinkingLevel[] | undefined {
  const router = raw.reasoning && typeof raw.reasoning === "object" ? (raw.reasoning as Record<string, unknown>) : undefined;
  const params = raw.supported_parameters && typeof raw.supported_parameters === "object" && !Array.isArray(raw.supported_parameters)
    ? (raw.supported_parameters as Record<string, unknown>)
    : undefined;
  const effortParam = params?.reasoning_effort && typeof params.reasoning_effort === "object" ? (params.reasoning_effort as Record<string, unknown>) : undefined;
  const values = raw.supported_reasoning_efforts ?? effortParam?.values ?? router?.supported_efforts;
  const levels = new Set<CustomThinkingLevel>();
  if (Array.isArray(values) && values.length) {
    for (const item of values) {
      if (typeof item !== "string") continue;
      const lower = item.toLowerCase();
      if (lower === "none") levels.add("off");
      else if (lower === "ultra") levels.add("max");
      else if ((CUSTOM_THINKING_LEVELS as readonly string[]).includes(lower)) levels.add(lower as CustomThinkingLevel);
    }
    if (router?.mandatory === false) levels.add("off");
    if (router?.mandatory === true) levels.delete("off");
  } else {
    const nativeEffort = anthropicCaps?.effort && typeof anthropicCaps.effort === "object" ? (anthropicCaps.effort as Record<string, unknown>) : undefined;
    if (nativeEffort && supportedFlag(nativeEffort) !== false) {
      let sawAny = false;
      for (const level of CUSTOM_THINKING_LEVELS) {
        const flag = supportedFlag(nativeEffort[level]);
        if (flag !== undefined) {
          sawAny = true;
          if (flag) levels.add(level);
        }
      }
      const thinking = anthropicCaps?.thinking && typeof anthropicCaps.thinking === "object" ? (anthropicCaps.thinking as Record<string, unknown>) : undefined;
      const types = thinking?.types && typeof thinking.types === "object" ? (thinking.types as Record<string, unknown>) : undefined;
      const disabledFlag = supportedFlag(types?.disabled);
      if (sawAny && disabledFlag === true) levels.add("off");
      if (sawAny && disabledFlag === false) levels.delete("off");
    }
  }
  const ordered = CUSTOM_THINKING_LEVELS.filter((level) => levels.has(level));
  return ordered.length ? ordered : undefined;
}

/** Extracts display name, usages (language / image / video / unassigned), and capability metadata from one `/models` entry. */
function extractModelConfig(raw: Record<string, unknown>, id: string, api: CustomApi, url: string): { config?: CustomModelConfig; explicitUsages: boolean } | undefined {
  const kinds = declaredKinds(raw);
  const declaresImage = kinds.some((kind) => IMAGE_KINDS.test(kind));
  const declaresVideo = kinds.some((kind) => VIDEO_KINDS.test(kind));
  const declaresChat = kinds.some((kind) => CHAT_KINDS.test(kind));
  // Models explicitly declared as embedding, reranking, speech, or moderation cannot chat or generate images/videos.
  if (kinds.some((kind) => NOT_CHAT_KINDS.test(kind)) && !declaresChat && !declaresImage && !declaresVideo) return undefined;

  // Multi-protocol gateways (e.g. Command Code) list all models and declare which endpoints each serves,
  // while NewAPI / OhMyGame Gateway declare capability names in `supported_endpoint_types`.
  const rawEndpoints = Array.isArray(raw.supported_endpoints)
    ? raw.supported_endpoints.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean)
    : undefined;
  const endpoints = rawEndpoints?.length ? rawEndpoints : undefined;
  const endpointImage = Boolean(endpoints?.some((ep) => /\/images(?:\/|$)/i.test(ep)));
  const endpointVideo = Boolean(endpoints?.some((ep) => /\/videos(?:\/|$)/i.test(ep)));
  const endpointHasAnyChat = Boolean(endpoints && Object.values(CHAT_ENDPOINTS).some((ep) => ep && endpoints.includes(ep)));
  const chatEndpoint = CHAT_ENDPOINTS[api];

  const rawEndpointTypes = Array.isArray(raw.supported_endpoint_types)
    ? [...new Set(raw.supported_endpoint_types.filter((item): item is string => typeof item === "string").map((item) => item.trim().toLowerCase()).filter(Boolean))]
    : undefined;
  const endpointTypes = rawEndpointTypes?.length ? rawEndpointTypes : undefined;
  const endpointTypeImage = Boolean(endpointTypes?.some((type) => IMAGE_ENDPOINT_TYPES.has(type)));
  const endpointTypeVideo = Boolean(endpointTypes?.some((type) => VIDEO_ENDPOINT_TYPES.has(type)));
  const endpointTypeChatApis = endpointTypes
    ? [...new Set(endpointTypes.flatMap((type) => (Object.hasOwn(CHAT_ENDPOINT_TYPE_TO_API, type) ? [CHAT_ENDPOINT_TYPE_TO_API[type]!] : [])))]
    : [];
  const endpointTypeUnsupported = Boolean(endpointTypes?.some((type) => UNSUPPORTED_NON_CHAT_ENDPOINT_TYPES.has(type)));
  const chatApiResolution: ChatApiResolution | undefined =
    !isImageApi(api) && endpointTypeChatApis.length > 0 ? resolveCompatibleChatApi(api, url, endpointTypeChatApis) : undefined;

  if (
    endpoints &&
    chatEndpoint &&
    !endpoints.includes(chatEndpoint) &&
    !endpointImage &&
    !endpointVideo &&
    !endpointTypeImage &&
    !endpointTypeVideo &&
    endpointHasAnyChat &&
    chatApiResolution?.kind !== "override"
  ) {
    return undefined;
  }

  const out: CustomModelConfig = {};
  const rawName =
    (typeof raw.displayName === "string" && raw.displayName.trim()) ||
    (typeof raw.display_name === "string" && raw.display_name.trim()) ||
    (typeof raw.name === "string" && !raw.name.startsWith("models/") && raw.name.trim()) ||
    undefined;
  if (rawName && rawName !== id) out.name = rawName.slice(0, 80);

  // Classify usages from endpoint declarations + known media families + non-chat name guard.
  // Transport endpoint types (`openai`, `gemini`, etc.) describe wire compatibility, never chat purpose by themselves.
  const architecture = raw.architecture && typeof raw.architecture === "object" ? (raw.architecture as Record<string, unknown>) : undefined;
  const modalities = raw.modalities && typeof raw.modalities === "object" ? (raw.modalities as Record<string, unknown>) : undefined;
  const rawOutputs = Array.isArray(architecture?.output_modalities)
    ? architecture.output_modalities
    : Array.isArray(modalities?.output)
      ? modalities.output
      : undefined;
  const outputs = new Set<string>(rawOutputs ? rawOutputs.filter((item): item is string => typeof item === "string").map((item) => item.toLowerCase()) : []);
  if (declaresChat) outputs.add("text");
  if (declaresImage || endpointImage || endpointTypeImage) outputs.add("image");
  if (declaresVideo || endpointVideo || endpointTypeVideo) outputs.add("video");

  const rawDetectedImage = detectImageProtocol(id, url, api);
  const detectedImage =
    endpointTypes && endpointTypeImage && !endpointTypes.includes("gemini") && rawDetectedImage === "gemini-generate-content"
      ? defaultImageProtocolFor(url, api)
      : rawDetectedImage;
  const detectedVideo = detectVideoProtocol(id, url);
  // Evaluated only when `outputs` is empty (no explicit text/image/video declaration): dedicated non-chat or
  // endpoint declarations with zero compatible chat/media entries stay unassigned instead of defaulting to chat.
  const explicitNonChat = endpointTypeUnsupported || (Boolean(endpointTypes || endpoints) && endpointTypeChatApis.length === 0 && !endpointHasAnyChat);

  let explicitUsages = false;
  const usages: CustomModelUsages = {};

  if (outputs.size > 0) {
    explicitUsages = true;
    if (outputs.has("text")) usages.language = true;
    if (outputs.has("image")) usages.image = { protocol: detectedImage ?? defaultImageProtocolFor(url, api) };
    if (outputs.has("video")) usages.video = { protocol: detectedVideo ?? defaultVideoProtocolFor(url) };
    out.usages = usages;
  } else if (explicitNonChat) {
    explicitUsages = true;
    out.usages = {};
  } else if (isImageApi(api)) {
    usages.image = { protocol: "openai-images" };
    out.usages = usages;
  } else if (detectedImage) {
    explicitUsages = true;
    usages.image = { protocol: detectedImage };
    out.usages = usages;
  } else if (detectedVideo) {
    explicitUsages = true;
    usages.video = { protocol: detectedVideo };
    out.usages = usages;
  } else if (namedNotForChat(id)) {
    explicitUsages = true;
    out.usages = {};
  } else if (api === "google-generative-ai" && Array.isArray(raw.supportedGenerationMethods)) {
    const methods = raw.supportedGenerationMethods.filter((item): item is string => typeof item === "string");
    if (methods.length && !methods.includes("generateContent")) {
      explicitUsages = true;
      out.usages = {};
    }
  }

  if (chatApiResolution && (out.usages === undefined || Boolean(out.usages.language))) {
    if (chatApiResolution.kind === "override") {
      out.api = chatApiResolution.api;
    } else if (chatApiResolution.kind === "incompatible") {
      explicitUsages = true;
      if (out.usages) {
        delete out.usages.language;
      } else {
        out.usages = {};
      }
    }
  }

  const topProvider = raw.top_provider && typeof raw.top_provider === "object" ? (raw.top_provider as Record<string, unknown>) : undefined;
  const routeContext = positiveInt(topProvider?.context_length, 1024, 10_000_000);
  const modelContext =
    positiveInt(raw.context_length, 1024, 10_000_000) ??
    positiveInt(raw.context_window, 1024, 10_000_000) ??
    positiveInt(raw.inputTokenLimit, 1024, 10_000_000) ??
    positiveInt(raw.max_input_tokens, 1024, 10_000_000) ??
    positiveInt(raw.max_model_len, 1024, 10_000_000);
  const contextWindow = routeContext !== undefined && modelContext !== undefined ? Math.min(routeContext, modelContext) : (routeContext ?? modelContext);
  if (contextWindow !== undefined) out.contextWindow = contextWindow;

  const maxTokens =
    positiveInt(topProvider?.max_completion_tokens, 1, 2_000_000) ??
    positiveInt(raw.max_completion_tokens, 1, 2_000_000) ??
    positiveInt(raw.max_output_tokens, 1, 2_000_000) ??
    positiveInt(raw.max_tokens, 1, 2_000_000) ??
    positiveInt(raw.outputTokenLimit, 1, 2_000_000);
  if (maxTokens !== undefined && (contextWindow === undefined || maxTokens <= contextWindow)) out.maxTokens = maxTokens;

  const capabilities = raw.capabilities && typeof raw.capabilities === "object" ? (raw.capabilities as Record<string, unknown>) : undefined;
  const anthropicCaps = api === "anthropic-messages" ? capabilities : undefined;
  const inputs = Array.isArray(architecture?.input_modalities) ? architecture.input_modalities : Array.isArray(modalities?.input) ? modalities.input : undefined;
  const anthropicVision = supportedFlag(anthropicCaps?.image_input);
  if (anthropicVision === true || inputs?.includes("image") || raw.vision === true || capabilities?.vision === true) out.vision = true;
  else if (anthropicVision === false || raw.vision === false || capabilities?.vision === false || (inputs && inputs.length > 0)) out.vision = false;

  const params = Array.isArray(raw.supported_parameters) ? raw.supported_parameters : undefined;
  const thinkingLevels = extractThinkingLevels(raw, anthropicCaps);
  const anthropicThinking = supportedFlag(anthropicCaps?.thinking);
  if (
    params?.includes("reasoning") ||
    params?.includes("include_reasoning") ||
    params?.includes("reasoning_effort") ||
    raw.reasoning === true ||
    raw.thinking === true ||
    capabilities?.reasoning === true ||
    anthropicThinking === true ||
    Boolean(thinkingLevels?.length)
  ) {
    out.reasoning = true;
    if (thinkingLevels?.length) out.thinkingLevels = thinkingLevels;
  } else if (raw.reasoning === false || raw.thinking === false || capabilities?.reasoning === false || anthropicThinking === false) {
    out.reasoning = false;
  }

  return { config: cleanModelConfig(out, api), explicitUsages };
}

const MAX_DISCOVER_PAGES = 20;
const MAX_DISCOVER_MODELS = 2_000;

interface DiscoverCandidate {
  modelsUrl: string;
  resolvedBase: string;
}

function discoveryCandidates(base: string, api: CustomApi): DiscoverCandidate[] {
  if (api === "anthropic-messages") {
    if (/\/v1$/i.test(base)) return [{ modelsUrl: `${base}/models`, resolvedBase: base }];
    return [
      { modelsUrl: `${base}/v1/models`, resolvedBase: base },
      { modelsUrl: `${base}/models`, resolvedBase: base },
    ];
  }
  if (api === "google-generative-ai") {
    const list: DiscoverCandidate[] = [{ modelsUrl: `${base}/models`, resolvedBase: base }];
    if (!/\/v1beta$/i.test(base)) {
      const altBase = `${base.replace(/\/v1$/i, "")}/v1beta`;
      list.push({ modelsUrl: `${altBase}/models`, resolvedBase: altBase });
    }
    return list;
  }
  const list: DiscoverCandidate[] = [{ modelsUrl: `${base}/models`, resolvedBase: base }];
  if (!/\/v1$/i.test(base)) {
    const altBase = `${base}/v1`;
    list.push({ modelsUrl: `${altBase}/models`, resolvedBase: altBase });
  }
  return list;
}

interface DiscoveredModelsResult {
  models: string[];
  modelConfigs: Record<string, CustomModelConfig>;
  /** Set of model IDs whose usages were determined directly by endpoint metadata or family heuristics (rather than default fallback). */
  classifiedIds: Set<string>;
  /** Normalized/probed Base URL when it differed from the raw trimmed input URL. */
  resolvedUrl?: string;
  truncated: boolean;
}

/**
 * Lists models from an endpoint (`GET <url>/models`), with smart URL normalization/fallback probing,
 * Anthropic/Google pagination, automatic model classification (language / image / video / unassigned),
 * and capability extraction.
 */
export async function discoverModels(
  url: string,
  api: CustomApi,
  key: string | undefined,
  signal: AbortSignal,
): Promise<DiscoveredModelsResult> {
  const rawTrimmed = url.trim().replace(/\/+$/, "");
  const { url: base, normalized } = normalizeUserBaseUrl(url);
  const headers: Record<string, string> =
    api === "anthropic-messages"
      ? { accept: "application/json", "anthropic-version": "2023-06-01", ...(key ? { "x-api-key": key } : {}) }
      : api === "google-generative-ai"
        ? { accept: "application/json", ...(key ? { "x-goog-api-key": key } : {}) }
        : { accept: "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) };

  const candidates = discoveryCandidates(base, api);
  let lastError: Error | undefined;

  for (let idx = 0; idx < candidates.length; idx++) {
    const candidate = candidates[idx]!;
    const hasFallback = idx + 1 < candidates.length;
    const models: string[] = [];
    const seen = new Set<string>();
    const configEntries: [string, CustomModelConfig][] = [];
    const classifiedIds = new Set<string>();
    let truncated = false;
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    let fallbackToNext = false;

    for (let page = 0; page < MAX_DISCOVER_PAGES; page++) {
      const reqUrl = new URL(candidate.modelsUrl);
      if (api === "anthropic-messages") {
        reqUrl.searchParams.set("limit", "100");
        if (cursor) reqUrl.searchParams.set("after_id", cursor);
      } else if (api === "google-generative-ai") {
        reqUrl.searchParams.set("pageSize", "100");
        if (cursor) reqUrl.searchParams.set("pageToken", cursor);
      }
      const response = await netFetch(reqUrl.toString(), { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
      if (!response.ok) {
        if (page === 0 && hasFallback && (response.status === 404 || response.status === 405)) {
          fallbackToNext = true;
          lastError = new Error(`HTTP ${response.status}`);
          break;
        }
        throw new Error(`HTTP ${response.status}`);
      }
      let body: { data?: Record<string, unknown>[]; models?: Record<string, unknown>[]; has_more?: unknown; last_id?: unknown; nextPageToken?: unknown };
      try {
        body = (await response.json()) as typeof body;
      } catch {
        if (page === 0 && hasFallback) {
          fallbackToNext = true;
          lastError = new Error("endpoint did not return JSON");
          break;
        }
        throw new Error("endpoint did not return a model list");
      }
      const items = api === "google-generative-ai" && Array.isArray(body.models) ? body.models : Array.isArray(body.data) ? body.data : undefined;
      if (!items) {
        if (page === 0 && hasFallback) {
          fallbackToNext = true;
          lastError = new Error("incompatible model list format");
          break;
        }
        throw new Error("it lists none");
      }
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const rawId = api === "google-generative-ai" && Array.isArray(body.models) ? (typeof item.name === "string" ? item.name.replace(/^models\//, "") : undefined) : item.id;
        if (typeof rawId !== "string" || !rawId.trim() || seen.has(rawId.trim())) continue;
        const cleanId = rawId.trim();
        const extracted = extractModelConfig(item, cleanId, api, candidate.resolvedBase);
        if (!extracted) continue;
        if (models.length >= MAX_DISCOVER_MODELS) {
          truncated = true;
          break;
        }
        seen.add(cleanId);
        models.push(cleanId);
        if (extracted.explicitUsages) classifiedIds.add(cleanId);
        if (extracted.config) configEntries.push([cleanId, extracted.config]);
      }
      if (truncated) break;
      const nextCursor =
        api === "anthropic-messages" && body.has_more === true && typeof body.last_id === "string" && body.last_id.trim()
          ? body.last_id.trim()
          : api === "google-generative-ai" && typeof body.nextPageToken === "string" && body.nextPageToken.trim()
            ? body.nextPageToken.trim()
            : undefined;
      if (nextCursor) {
        if (seenCursors.has(nextCursor) || page + 1 >= MAX_DISCOVER_PAGES) {
          truncated = true;
          break;
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      } else {
        if (body.has_more === true || (typeof body.nextPageToken === "string" && body.nextPageToken.length > 0)) {
          truncated = true;
        }
        break;
      }
    }

    if (fallbackToNext) continue;
    if (!models.length) {
      if (hasFallback) {
        lastError = new Error("it lists none");
        continue;
      }
      throw new Error("it lists none");
    }
    const resolvedUrl = normalized || candidate.resolvedBase !== rawTrimmed ? candidate.resolvedBase : undefined;
    return { models, modelConfigs: Object.fromEntries(configEntries), classifiedIds, ...(resolvedUrl ? { resolvedUrl } : {}), truncated };
  }

  throw lastError ?? new Error("it lists none");
}
