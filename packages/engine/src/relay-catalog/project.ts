// Pure projections from the canonical `RelayModel[]` snapshot to Pi, Claude Code, Codex, and Media entries.
// Ensures consistent model classification, accurate per-model Pi wire APIs/base URLs, and clean separation
// between structural topology changes (which require Pi/catalog updates) and health-only changes (UI-only).
import type { ChatModel, RelayModel } from "@omg/protocol";
import { type CustomLanguageApi, type CustomModelConfig, toPiModel } from "../providers/custom.ts";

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

function isAudioRelayModel(model: RelayModel): boolean {
  return (
    model.modalities.output.includes("audio") ||
    model.endpoints.includes("tts") ||
    model.endpoints.includes("audio-generation")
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
  if (isImageRelayModel(model) || isVideoRelayModel(model) || isAudioRelayModel(model) || is3DRelayModel(model)) {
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
  return entitledRelayModels(models).filter(isAudioRelayModel);
}

export function entitled3DModels(models: readonly RelayModel[]): RelayModel[] {
  return entitledRelayModels(models).filter(is3DRelayModel);
}

/** Chooses the highest-fidelity Pi wire API for a relay chat model strictly from its declared `endpoints`. */
export function piWireApiForModel(model: RelayModel): CustomLanguageApi {
  const endpoints = new Set(model.endpoints);
  const vendor = model.vendor.toLowerCase();
  const id = model.id.toLowerCase();
  if (endpoints.has("anthropic") && (vendor.includes("anthropic") || id.includes("claude"))) {
    return "anthropic-messages";
  }
  if (endpoints.has("openai-response") && (vendor.includes("openai") || /^(?:gpt-|o[134]|codex)/.test(id))) {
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

/** Projects entitled chat models into Pi's `ohmygame` provider entry, reusing `toPiModel()` + optional `models.dev` enrichment. */
export function projectPiProvider(
  models: readonly RelayModel[],
  engineUrl: string,
  enrichment: Record<string, CustomModelConfig> = {},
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
      const enriched = Object.hasOwn(enrichment, model.id) ? enrichment[model.id] : undefined;
      const config: CustomModelConfig = {
        ...enriched,
        ...(model.name && model.name !== model.id ? { name: model.name } : {}),
        ...(wireApi !== providerApi ? { api: wireApi, baseUrl: wireBaseUrl } : {}),
        ...(model.capabilities.vision !== undefined ? { vision: model.capabilities.vision } : {}),
        ...(model.capabilities.reasoning !== undefined ? { reasoning: model.capabilities.reasoning } : {}),
        ...(model.capabilities.context_length && model.capabilities.context_length > 0 ? { contextWindow: model.capabilities.context_length } : {}),
        ...(model.capabilities.max_output_tokens && model.capabilities.max_output_tokens > 0 ? { maxTokens: model.capabilities.max_output_tokens } : {}),
      };
      return toPiModel(model.id, providerUrl, providerApi, config);
    }),
  };
}

/**
 * Projects entitled chat models strictly from `endpoints` for Claude Code (`anthropic`) or Codex (`openai-response`),
 * attaching multiplier, health, routability, vendor, and reasoning efforts.
 */
export function projectModelsForAgent(models: readonly RelayModel[], agent: "claude" | "codex"): ChatModel[] {
  const requiredEndpoint = agent === "claude" ? "anthropic" : "openai-response";
  return entitledChatModels(models)
    .filter((model) => model.endpoints.includes(requiredEndpoint))
    .map((model) => ({
      id: `${OWN_MODEL_PREFIX}${model.id}`,
      title: model.name || model.id,
      description: "OhMyGame",
      ...(model.capabilities.reasoning ? { efforts: ["low", "medium", "high"], defaultEffort: "medium" } : {}),
      ...(model.active_multiplier !== null ? { multiplier: model.active_multiplier } : {}),
      health: model.health,
      routable: model.routable,
      vendor: model.vendor,
    }));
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
