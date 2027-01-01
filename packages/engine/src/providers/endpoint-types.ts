// Canonical NewAPI / OhMyGame Relay endpoint-type taxonomy shared by custom provider discovery and
// OhMyGame's managed RelayCatalog projections (without circular imports or public protocol coupling).
import type { CustomLanguageApi } from "./custom.ts";

/** Relay / NewAPI conversational endpoint type names mapped to Pi wire APIs. */
export const CHAT_ENDPOINT_TYPE_TO_API: Readonly<Record<string, CustomLanguageApi>> = {
  openai: "openai-completions",
  "openai-response": "openai-responses",
  anthropic: "anthropic-messages",
  gemini: "google-generative-ai",
};

/** Conversational endpoint types recognized across managed Relay and NewAPI `/v1/models` responses. */
export const CHAT_ENDPOINT_TYPES: ReadonlySet<string> = new Set(Object.keys(CHAT_ENDPOINT_TYPE_TO_API));

/** Dedicated image-generation endpoint types. */
export const IMAGE_ENDPOINT_TYPES: ReadonlySet<string> = new Set([
  "image-generation",
  "openai-image",
]);

/** Dedicated video-generation endpoint types. */
export const VIDEO_ENDPOINT_TYPES: ReadonlySet<string> = new Set([
  "openai-video",
  "video-generation",
]);

/** Non-chat endpoint types that do not represent conversational chat or image/video generation. */
export const UNSUPPORTED_NON_CHAT_ENDPOINT_TYPES: ReadonlySet<string> = new Set([
  "embeddings",
  "rerank",
  "jina-rerank",
  "tts",
  "stt",
  "audio-generation",
  "moderation",
]);

/** All dedicated non-chat endpoint types (image, video, audio, embedding, rerank, moderation). */
export const DEDICATED_NON_CHAT_ENDPOINT_TYPES: ReadonlySet<string> = new Set([
  ...IMAGE_ENDPOINT_TYPES,
  ...VIDEO_ENDPOINT_TYPES,
  ...UNSUPPORTED_NON_CHAT_ENDPOINT_TYPES,
]);
