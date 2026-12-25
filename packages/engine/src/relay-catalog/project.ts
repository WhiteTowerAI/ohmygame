// Pure projections from the canonical `RelayModel[]` snapshot to Pi, Claude Code, Codex, and Media entries.
// Ensures consistent model classification, accurate per-model Pi wire APIs/base URLs, and clean separation
// between structural topology changes (which require Pi/catalog updates) and health-only changes (UI-only).
import type { ChatModel, RelayModel } from "@omg/protocol";
import { type CustomLanguageApi, type CustomModelConfig, inferModelConfig, type PiModelWireExtras, toPiModel } from "../providers/custom.ts";
import {
  type PiBuiltinModelCompat,
  type PiBuiltinModelIndex,
  type PiThinkingLevel,
  type PiThinkingLevelMap,
  stripTrailingDate,
  thinkingLevelsFromMap,
} from "../providers/pi-runtime.ts";

export const GATEWAY_PATH = "/gateway";
export const GATEWAY_KEY_VARIABLE = "OMG_GATEWAY_KEY";
const OWN_MODEL_PREFIX = "ohmygame/";

const CHAT_ENDPOINTS = new Set(["openai", "openai-response", "anthropic", "gemini"]);
const DEDICATED_NON_CHAT_ENDPOINTS = new Set([
  "image-generation",
  "openai-video",
  "video-generation",
  "embeddings",
  "rerank",
  "jina-rerank",
  "tts",
  "stt",
  "audio-generation",
  "moderation",
]);

export const isOwnModel = (model: string | undefined): boolean => Boolean(model?.startsWith(OWN_MODEL_PREFIX));
export const relayModelId = (model: string): string => (isOwnModel(model) ? model.slice(OWN_MODEL_PREFIX.length) : model);

function isImageRelayModel(model: RelayModel): boolean {
  return model.modalities.output.includes("image") || model.endpoints.includes("image-generation");
}

function isVideoRelayModel(model: RelayModel): boolean {
  return (
    model.modalities.output.includes("video") ||
    model.endpoints.includes("video-generation") ||
    model.endpoints.includes("openai-video")
  );
}

function is3DRelayModel(model: RelayModel): boolean {
  return model.modalities.output.includes("3d");
}

/**
 * Whether a relay model is a conversational LLM suitable for Pi, Claude Code, or Codex.
 * Dedicated image/video/audio/3D models are excluded even when a relay exposes them on `/chat/completions`.
 */
function isChatRelayModel(model: RelayModel): boolean {
  if (isImageRelayModel(model) || isVideoRelayModel(model) || model.modalities.output.includes("audio") || is3DRelayModel(model)) {
    return false;
  }
  if (!model.modalities.output.includes("text")) return false;
  if (!model.endpoints.length) return false;
  return (
    !model.endpoints.some((endpoint) => DEDICATED_NON_CHAT_ENDPOINTS.has(endpoint)) &&
    model.endpoints.some((endpoint) => CHAT_ENDPOINTS.has(endpoint))
  );
}

function entitledRelayModels(models: readonly RelayModel[]): RelayModel[] {
  return models.filter((model) => model.entitled);
}

export function entitledChatModels(models: readonly RelayModel[]): RelayModel[] {
  return entitledRelayModels(models).filter(isChatRelayModel);
}

export function entitledImageModels(models: readonly RelayModel[]): RelayModel[] {
  return entitledRelayModels(models).filter(isImageRelayModel);
}

export function entitledVideoModels(models: readonly RelayModel[]): RelayModel[] {
  return entitledRelayModels(models).filter(isVideoRelayModel);
}

export function entitledAudioModels(models: readonly RelayModel[]): RelayModel[] {
  // Audio output alone does not grant access to /v1/audio/speech.
  return entitledRelayModels(models).filter(({ endpoints, capabilities }) =>
    endpoints.includes("audio-generation") &&
    (!capabilities.formats || capabilities.formats.length > 0) &&
    (!capabilities.voice_required || capabilities.voices?.length),
  );
}

export function entitled3DModels(models: readonly RelayModel[]): RelayModel[] {
  return entitledRelayModels(models).filter(is3DRelayModel);
}

/** Chooses the highest-fidelity Pi wire API for a relay chat model strictly from its declared `endpoints`. */
export function piWireApiForModel(model: RelayModel): CustomLanguageApi {
  const endpoints = new Set(model.endpoints);
  const vendor = model.vendor.toLowerCase();
  const id = model.id.toLowerCase();
  const bare = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id;
  if (endpoints.has("anthropic") && (vendor.includes("anthropic") || id.includes("claude"))) {
    return "anthropic-messages";
  }
  if (endpoints.has("openai-response") && (vendor.includes("openai") || /^(?:gpt-|o[134]|codex)/.test(bare))) {
    return "openai-responses";
  }
  if (endpoints.has("gemini") && (vendor.includes("google") || id.includes("gemini"))) {
    return "google-generative-ai";
  }
  if (endpoints.has("openai")) return "openai-completions";
  if (endpoints.has("anthropic")) return "anthropic-messages";
  if (endpoints.has("openai-response")) return "openai-responses";
  if (endpoints.has("gemini")) return "google-generative-ai";
  return "openai-completions";
}

/** Exact gateway base URL for a given Pi wire API. */
function gatewayBaseUrlForApi(engineUrl: string, api: CustomLanguageApi): string {
  const base = engineUrl.replace(/\/+$/, "");
  if (api === "anthropic-messages") return `${base}${GATEWAY_PATH}`;
  if (api === "google-generative-ai") return `${base}${GATEWAY_PATH}/v1beta`;
  return `${base}${GATEWAY_PATH}/v1`;
}

export interface ResolveRelayModelOptions {
  wireApi?: CustomLanguageApi;
  builtinIndex?: PiBuiltinModelIndex;
  enrichment?: Record<string, CustomModelConfig>;
}

export interface ResolvedRelayModelMeta {
  name?: string;
  reasoning?: boolean;
  thinkingLevelMap?: PiThinkingLevelMap;
  thinkingLevels?: readonly PiThinkingLevel[];
  vision?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  compat?: PiBuiltinModelCompat;
}

/**
 * Resolves effective model metadata for a relay chat model using strict field-by-field precedence:
 * 1. Explicit Relay capability declaration (authoritative when defined, including explicit `false`)
 * 2. Bundled Pi built-in model catalog (local, zero-network, deterministic)
 * 3. Persisted `models.dev` enrichment
 * 4. Conservative family inference (`inferModelConfig`)
 * Missing fields never overwrite defined lower-priority values; explicit `reasoning: false` strips thinking maps and reasoning compat.
 */
export function resolveRelayModelMetadata(model: RelayModel, options: ResolveRelayModelOptions = {}): ResolvedRelayModelMeta {
  const wireApi = options.wireApi ?? piWireApiForModel(model);
  const builtin = options.builtinIndex?.resolve(model.id, { wireApi, vendor: model.vendor });
  const enriched = options.enrichment && Object.hasOwn(options.enrichment, model.id) ? options.enrichment[model.id] : undefined;
  const inferred = inferModelConfig(model.id);

  const reasoning =
    model.capabilities.reasoning !== undefined
      ? model.capabilities.reasoning
      : builtin !== undefined
        ? builtin.reasoning
        : enriched?.reasoning !== undefined
          ? enriched.reasoning
          : inferred?.reasoning;

  const vision =
    model.capabilities.vision !== undefined
      ? model.capabilities.vision
      : builtin !== undefined
        ? builtin.vision
        : enriched?.vision !== undefined
          ? enriched.vision
          : inferred?.vision;

  const contextWindow =
    model.capabilities.context_length && model.capabilities.context_length > 0
      ? model.capabilities.context_length
      : builtin?.contextWindow ?? enriched?.contextWindow ?? inferred?.contextWindow;

  const maxTokens =
    model.capabilities.max_output_tokens && model.capabilities.max_output_tokens > 0
      ? model.capabilities.max_output_tokens
      : builtin?.maxTokens ?? enriched?.maxTokens ?? inferred?.maxTokens;

  const name =
    model.name && model.name !== model.id
      ? model.name
      : builtin?.name && builtin.name !== model.id
        ? builtin.name
        : enriched?.name;

  const thinkingLevelMap = reasoning === true ? builtin?.thinkingLevelMap : undefined;
  const thinkingLevels =
    reasoning === true
      ? thinkingLevelMap
        ? thinkingLevelsFromMap(true, thinkingLevelMap)
        : enriched?.thinkingLevels
      : undefined;

  let compat: PiBuiltinModelCompat | undefined;
  if (builtin?.compat) {
    if (reasoning === true) {
      compat = { ...builtin.compat };
    } else if (builtin.compat.maxTokensField) {
      compat = { maxTokensField: builtin.compat.maxTokensField };
    }
  }

  return {
    ...(name ? { name } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    ...(thinkingLevels?.length ? { thinkingLevels } : {}),
    ...(vision !== undefined ? { vision } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(compat ? { compat } : {}),
  };
}

/**
 * Derived read-only view of `models` with resolved chat capabilities filled in wherever Relay left them omitted.
 * Raw stored `RelayModel[]` and `topologyFingerprint()` stay untouched.
 */
export function withResolvedCapabilities(
  models: readonly RelayModel[],
  options: { builtinIndex?: PiBuiltinModelIndex; enrichment?: Record<string, CustomModelConfig> } = {},
): RelayModel[] {
  return models.map((model) => {
    if (!isChatRelayModel(model)) return model;
    const resolved = resolveRelayModelMetadata(model, options);
    const caps = model.capabilities;
    const nextCaps = {
      ...caps,
      ...(caps.context_length === undefined && resolved.contextWindow !== undefined ? { context_length: resolved.contextWindow } : {}),
      ...(caps.max_output_tokens === undefined && resolved.maxTokens !== undefined ? { max_output_tokens: resolved.maxTokens } : {}),
      ...(caps.vision === undefined && resolved.vision !== undefined ? { vision: resolved.vision } : {}),
      ...(caps.reasoning === undefined && resolved.reasoning !== undefined ? { reasoning: resolved.reasoning } : {}),
    };
    return { ...model, capabilities: nextCaps };
  });
}

/** Projects entitled chat models into Pi's `ohmygame` provider entry, reusing `toPiModel()` + unified capability resolution. */
export function projectPiProvider(
  models: readonly RelayModel[],
  engineUrl: string,
  options: { builtinIndex?: PiBuiltinModelIndex; enrichment?: Record<string, CustomModelConfig> } = {},
): Record<string, unknown> | undefined {
  const chat = entitledChatModels(models);
  if (!chat.length) return undefined;
  const providerApi: CustomLanguageApi = "openai-completions";
  const providerUrl = gatewayBaseUrlForApi(engineUrl, providerApi);
  return {
    name: "OhMyGame",
    baseUrl: providerUrl,
    api: providerApi,
    apiKey: `$${GATEWAY_KEY_VARIABLE}`,
    models: chat.map((model) => {
      const wireApi = piWireApiForModel(model);
      const wireBaseUrl = gatewayBaseUrlForApi(engineUrl, wireApi);
      const resolved = resolveRelayModelMetadata(model, {
        wireApi,
        builtinIndex: options.builtinIndex,
        enrichment: options.enrichment,
      });
      const config: CustomModelConfig = {
        ...(resolved.name ? { name: resolved.name } : {}),
        ...(wireApi !== providerApi ? { api: wireApi, baseUrl: wireBaseUrl } : {}),
        ...(resolved.vision !== undefined ? { vision: resolved.vision } : {}),
        ...(resolved.reasoning !== undefined ? { reasoning: resolved.reasoning } : {}),
        ...(resolved.reasoning && !resolved.thinkingLevelMap && resolved.thinkingLevels?.length ? { thinkingLevels: [...resolved.thinkingLevels] } : {}),
        ...(resolved.contextWindow !== undefined ? { contextWindow: resolved.contextWindow } : {}),
        ...(resolved.maxTokens !== undefined ? { maxTokens: resolved.maxTokens } : {}),
      };
      const extras: PiModelWireExtras | undefined =
        resolved.thinkingLevelMap || resolved.compat
          ? {
              ...(resolved.thinkingLevelMap ? { thinkingLevelMap: resolved.thinkingLevelMap } : {}),
              ...(resolved.compat ? { compat: resolved.compat } : {}),
            }
          : undefined;
      return toPiModel(model.id, providerUrl, providerApi, config, extras);
    }),
  };
}

/** Native effort metadata captured directly from an agent CLI's raw model catalog before flattening. */
export interface NativeAgentModelEfforts {
  /** Explicitly `false` when the CLI declared the model does not support effort controls. */
  supportsEffort?: boolean;
  /** Validated selectable effort levels reported by the CLI (meaningful when length > 1). */
  efforts?: string[];
  /** Validated default effort level reported by the CLI (must be in `efforts`). */
  defaultEffort?: string;
}

const CLAUDE_VALID_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const CODEX_VALID_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh"] as const;
const FALLBACK_AGENT_EFFORTS = ["low", "medium", "high"];

function lookupNativeEfforts(
  nativeEfforts: ReadonlyMap<string, NativeAgentModelEfforts> | undefined,
  modelId: string,
): NativeAgentModelEfforts | undefined {
  if (!nativeEfforts || !nativeEfforts.size) return undefined;
  const lower = modelId.trim().toLowerCase();
  const bare = lower.includes("/") ? lower.slice(lower.indexOf("/") + 1) : lower;
  const direct = nativeEfforts.get(lower) ?? (bare !== lower ? nativeEfforts.get(bare) : undefined);
  if (direct) return direct;
  const undated = stripTrailingDate(bare);
  if (undated) {
    const hit = nativeEfforts.get(undated);
    if (hit) return hit;
  }
  // Match undated subscription ID (e.g. `claude-sonnet-4-5`) against a unique dated CLI entry (`claude-sonnet-4-5-20250929`).
  let datedMatch: NativeAgentModelEfforts | undefined;
  for (const [key, value] of nativeEfforts) {
    if (stripTrailingDate(key) === bare) {
      if (datedMatch && datedMatch !== value) return undefined;
      datedMatch = value;
    }
  }
  return datedMatch;
}

function fallbackEffortsForAgent(
  agent: "claude" | "codex",
  resolved: ResolvedRelayModelMeta,
): string[] | undefined {
  if (resolved.reasoning !== true) return undefined;
  const hasExplicitLevels = Boolean(resolved.thinkingLevelMap || resolved.thinkingLevels?.length);
  if (!hasExplicitLevels) return FALLBACK_AGENT_EFFORTS;
  const rawLevels = new Set<string>(resolved.thinkingLevels ?? thinkingLevelsFromMap(true, resolved.thinkingLevelMap));
  if (agent === "claude") {
    const filtered = CLAUDE_VALID_EFFORTS.filter((level) => rawLevels.has(level));
    return filtered.length > 1 ? [...filtered] : undefined;
  }
  // Codex uses `"none"` (never `"off"`) only when the model explicitly maps off -> "none".
  const codexSet = new Set<string>();
  if (resolved.thinkingLevelMap?.off === "none") codexSet.add("none");
  for (const level of rawLevels) {
    if (level !== "off" && level !== "max") codexSet.add(level);
  }
  const filtered = CODEX_VALID_EFFORTS.filter((level) => codexSet.has(level));
  return filtered.length > 1 ? [...filtered] : undefined;
}

export interface ProjectModelsForAgentOptions {
  builtinIndex?: PiBuiltinModelIndex;
  enrichment?: Record<string, CustomModelConfig>;
  nativeEfforts?: ReadonlyMap<string, NativeAgentModelEfforts>;
  configuredEffort?: string;
}

/**
 * Projects entitled chat models strictly from `endpoints` for Claude Code (`anthropic`) or Codex (`openai-response`),
 * attaching multiplier, health, routability, vendor, and truthful reasoning efforts without fabricating unknown defaults.
 */
export function projectModelsForAgent(
  models: readonly RelayModel[],
  agent: "claude" | "codex",
  options: ProjectModelsForAgentOptions = {},
): ChatModel[] {
  const requiredEndpoint = agent === "claude" ? "anthropic" : "openai-response";
  const agentWireApi: CustomLanguageApi = agent === "claude" ? "anthropic-messages" : "openai-responses";
  return entitledChatModels(models)
    .filter((model) => model.endpoints.includes(requiredEndpoint))
    .map((model) => {
      let efforts: string[] | undefined;
      let defaultEffort: string | undefined;

      // Explicit Relay `reasoning: false` is authoritative and disables effort controls.
      if (model.capabilities.reasoning !== false) {
        const native = lookupNativeEfforts(options.nativeEfforts, model.id);
        if (native?.supportsEffort === false) {
          efforts = undefined;
        } else if (native?.efforts && native.efforts.length > 1) {
          efforts = native.efforts;
          if (options.configuredEffort && efforts.includes(options.configuredEffort)) {
            defaultEffort = options.configuredEffort;
          } else if (native.defaultEffort && efforts.includes(native.defaultEffort)) {
            defaultEffort = native.defaultEffort;
          }
        } else {
          const resolved = resolveRelayModelMetadata(model, {
            wireApi: agentWireApi,
            builtinIndex: options.builtinIndex,
            enrichment: options.enrichment,
          });
          efforts = fallbackEffortsForAgent(agent, resolved);
          if (efforts && options.configuredEffort && efforts.includes(options.configuredEffort)) {
            defaultEffort = options.configuredEffort;
          }
        }
      }

      return {
        id: `${OWN_MODEL_PREFIX}${model.id}`,
        title: model.name || model.id,
        description: "OhMyGame",
        ...(efforts && efforts.length > 1 ? { efforts, ...(defaultEffort ? { defaultEffort } : {}) } : {}),
        ...(model.active_multiplier !== null ? { multiplier: model.active_multiplier } : {}),
        health: model.health,
        routable: model.routable,
        vendor: model.vendor,
      };
    });
}

/** Lists agent-ready model IDs (without `ohmygame/` prefix) for `gateway_status`. */
export function projectAgentModelIds(models: readonly RelayModel[]): { pi: string[]; claude: string[]; codex: string[] } {
  const chat = entitledChatModels(models);
  return {
    pi: chat.map((model) => model.id),
    claude: chat.filter((model) => model.endpoints.includes("anthropic")).map((model) => model.id),
    codex: chat.filter((model) => model.endpoints.includes("openai-response")).map((model) => model.id),
  };
}

/** Lists entitled media model IDs by modality for `gateway_status`. */
export function projectMediaModelIds(models: readonly RelayModel[]): { image: string[]; video: string[]; audio: string[]; "3d": string[] } {
  return {
    image: entitledImageModels(models).map((model) => model.id),
    video: entitledVideoModels(models).map((model) => model.id),
    audio: entitledAudioModels(models).map((model) => model.id),
    "3d": entitled3DModels(models).map((model) => model.id),
  };
}

/**
 * Structural fingerprint covering entitled models, endpoints, modalities, capabilities, billing type, and multipliers.
 * Intentionally excludes live `health` and `routable` so health-only updates never restart Pi or rebuild media entries.
 */
export function topologyFingerprint(models: readonly RelayModel[]): string {
  return JSON.stringify(
    models
      .filter((model) => model.entitled)
      .map((model) => ({
        id: model.id,
        name: model.name,
        vendor: model.vendor,
        modalities: model.modalities,
        endpoints: model.endpoints,
        capabilities: model.capabilities,
        billing_type: model.billing_type,
        active_multiplier: model.active_multiplier,
      })),
  );
}

/** Health-only fingerprint covering live `health` and `routable` across all models. */
export function healthFingerprint(models: readonly RelayModel[]): string {
  return JSON.stringify(
    models.map((model) => ({
      id: model.id,
      health: model.health,
      routable: model.routable,
    })),
  );
}
