// Custom provider media generation entries: dynamically registered in the catalog (`custom-providers` group)
// whenever a custom provider has models configured for `image` or `video` usage. Supports OpenAI Images (with
// /images/edits reference images), Gemini generateContent, OpenRouter Images, OpenAI Chat Completions image
// relays, OpenRouter Videos, and Seedance (Volcengine Ark) video tasks.
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Type, type TSchema } from "typebox";
import { defineEntry, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { netFetch, readResponseBytes, ResponseTooLargeError } from "../core/network.ts";
import { MAX_PICTURE_BYTES, readReferencePictures } from "../generate/codex-image.ts";
import { pictureType, type PictureType } from "../image/picture.ts";
import { projectRoot, resolveProjectInput } from "../project/paths.ts";
import {
  CUSTOM_IMAGE_ASPECT_RATIOS,
  CUSTOM_IMAGE_RESOLUTIONS,
  CUSTOM_VIDEO_ASPECT_RATIOS,
  CUSTOM_VIDEO_RESOLUTIONS,
  sameOrigin,
  type CustomImageUsage,
  type CustomProvider,
  type CustomVideoUsage,
} from "./custom.ts";

const MAX_VIDEO = 256 * 1024 * 1024;
const IMAGE_TIMEOUT_MS = 5 * 60_000;
const VIDEO_MAX_WAIT_MS = 15 * 60_000;
const VIDEO_POLL_TIMEOUT_MS = 60_000;
const MAX_POLL_FAILURES = 3;

const DEFAULT_VIDEO_DURATIONS = [4, 5, 6, 8, 10, 12];

/** Pixel sizes OpenAI-compatible Images APIs take for each resolution and aspect ratio. */
const OPENAI_IMAGE_SIZES: Record<string, Record<string, string>> = {
  "1K": {
    "1:1": "1024x1024",
    "2:3": "1024x1536",
    "3:2": "1536x1024",
    "3:4": "960x1280",
    "4:3": "1280x960",
    "4:5": "1024x1280",
    "5:4": "1280x1024",
    "9:16": "864x1536",
    "16:9": "1536x864",
    "21:9": "1456x624",
  },
  "2K": {
    "1:1": "2048x2048",
    "2:3": "1344x2016",
    "3:2": "2016x1344",
    "3:4": "1536x2048",
    "4:3": "2048x1536",
    "4:5": "1600x2000",
    "5:4": "2000x1600",
    "9:16": "1152x2048",
    "16:9": "2048x1152",
    "21:9": "2016x864",
  },
  "4K": {
    "1:1": "2880x2880",
    "2:3": "2304x3456",
    "3:2": "3456x2304",
    "3:4": "2448x3264",
    "4:3": "3264x2448",
    "4:5": "2560x3200",
    "5:4": "3200x2560",
    "9:16": "2160x3840",
    "16:9": "3840x2160",
    "21:9": "3808x1632",
  },
};

interface CustomImageModelSpec {
  id: string;
  name?: string;
  usage: CustomImageUsage;
}

interface CustomVideoModelSpec {
  id: string;
  name?: string;
  usage: CustomVideoUsage;
}

const mimeOf = (type: PictureType) => (type === "jpg" ? "image/jpeg" : `image/${type}`);

function safeFileSegment(model: string): string {
  return model.replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "") || "model";
}

function hashBytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex").slice(0, 10);
}

function pollIntervalMs(): number {
  const override = Number(process.env.OMG_CUSTOM_POLL_MS);
  return Number.isFinite(override) && override >= 10 && override <= 60_000 ? override : 5_000;
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new EngineError("cancelled", "Cancelled"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new EngineError("cancelled", "Cancelled"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function downloadBytes(url: string, maxBytes: number, headers: Record<string, string>, signal: AbortSignal, label: string): Promise<Buffer> {
  if (!/^https?:\/\//i.test(url)) throw new EngineError("failed", `${label} returned an invalid download URL`);
  const response = await netFetch(url, { headers, signal, redirect: "follow" });
  if (!response.ok) throw new EngineError("failed", `Couldn't download from ${label} (HTTP ${response.status})`);
  try {
    const raw = await readResponseBytes(response, maxBytes, label);
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  } catch (cause) {
    if (cause instanceof ResponseTooLargeError) throw new EngineError("failed", `File returned by ${label} is too large`);
    throw cause;
  }
}

async function decodeImagePayload(
  payload: { b64_json?: unknown; url?: unknown } | undefined,
  baseUrl: string,
  authHeaders: Record<string, string>,
  signal: AbortSignal,
  providerName: string,
): Promise<{ bytes: Buffer; type: PictureType }> {
  let bytes: Buffer | undefined;
  if (typeof payload?.b64_json === "string" && payload.b64_json.trim()) {
    const cleaned = payload.b64_json.trim().replace(/^data:[^,]*,/, "");
    if (cleaned.length > Math.ceil(MAX_PICTURE_BYTES / 3) * 4 + 64) throw new EngineError("failed", `${providerName} returned an image that is too large`);
    bytes = Buffer.from(cleaned, "base64");
  } else if (typeof payload?.url === "string" && payload.url.trim()) {
    const trimmed = payload.url.trim();
    if (trimmed.startsWith("data:")) {
      const match = /^data:image\/[^;]+;base64,(.+)$/i.exec(trimmed);
      if (match?.[1]) bytes = Buffer.from(match[1], "base64");
    } else {
      const headers = sameOrigin(trimmed, baseUrl) ? authHeaders : {};
      bytes = await downloadBytes(trimmed, MAX_PICTURE_BYTES, headers, signal, providerName);
    }
  }
  const type = bytes && pictureType(bytes);
  if (!bytes || !type) throw new EngineError("failed", `${providerName} returned no picture`);
  return { bytes, type };
}

function errorMessage(body: unknown, fallback: string): string {
  if (body && typeof body === "object") {
    const obj = body as { error?: unknown; message?: unknown };
    if (typeof obj.error === "string" && obj.error.trim()) return obj.error.trim().slice(0, 500);
    if (obj.error && typeof obj.error === "object") {
      const nested = (obj.error as { message?: unknown; code?: unknown }).message ?? (obj.error as { code?: unknown }).code;
      if (typeof nested === "string" && nested.trim()) return nested.trim().slice(0, 500);
    }
    if (typeof obj.message === "string" && obj.message.trim()) return obj.message.trim().slice(0, 500);
  }
  return fallback;
}

function safeErrorCode(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const obj = body as { error?: unknown; code?: unknown };
  const raw = obj.error && typeof obj.error === "object" ? (obj.error as { code?: unknown }).code : obj.code;
  return typeof raw === "string" && /^[a-zA-Z0-9._-]{1,64}$/.test(raw) ? raw : undefined;
}

function throwProviderHttpError(provider: CustomProvider, status: number, body: unknown): never {
  if (status === 401) {
    const code = safeErrorCode(body);
    throw new EngineError("auth_required", `${provider.name} rejected the configured key${code ? ` (${code})` : ""}. Check ${provider.name} in Settings → Providers.`, { next: `omg provider key ${provider.id} <key>` });
  }
  throw new EngineError("failed", `${provider.name} HTTP ${status}: ${errorMessage(body, "request failed")}`);
}

/** Builds a Gemini `:generateContent` URL from a provider's Base URL (mapping trailing `/v1` to `/v1beta`). */
function geminiGenerateContentUrl(baseUrl: string, model: string): string {
  const parsed = new URL(baseUrl);
  const pathname = parsed.pathname.replace(/\/+$/, "");
  const prefix = pathname.endsWith("/models")
    ? pathname
    : pathname.endsWith("/v1beta")
      ? `${pathname}/models`
      : pathname.endsWith("/v1")
        ? `${pathname}beta/models`
        : `${pathname}/v1beta/models`;
  parsed.pathname = `${prefix}/${encodeURIComponent(model)}:generateContent`;
  return parsed.toString();
}

const MAX_MASK = 4 * 1024 * 1024;

async function readMask(file: string | undefined, cwd: string, root: string): Promise<Buffer | undefined> {
  if (!file) return undefined;
  const { real } = await resolveProjectInput(root, cwd, file);
  const info = await stat(real).catch(() => {
    throw new EngineError("not_found", `No mask ${file}`);
  });
  if (!info.isFile()) throw new EngineError("not_found", `No mask ${file}`);
  if (info.size >= MAX_MASK) throw new EngineError("invalid_input", `${file} is too large for an edit mask (must be under 4 MB)`);
  const bytes = await readFile(real).catch(() => {
    throw new EngineError("not_found", `No mask ${file}`);
  });
  if (bytes.length >= MAX_MASK) throw new EngineError("invalid_input", `${file} is too large for an edit mask (must be under 4 MB)`);
  if (pictureType(bytes) !== "png") throw new EngineError("invalid_input", `${file} must be a PNG mask`);
  return bytes;
}

async function runOpenAiImages(
  provider: CustomProvider,
  baseUrl: string,
  model: string,
  prompt: string,
  aspectRatio: string | undefined,
  resolution: string | undefined,
  refs: { file: string; bytes: Buffer; type: PictureType }[],
  mask: Buffer | undefined,
  secret: string | undefined,
  signal: AbortSignal,
): Promise<{ bytes: Buffer; type: PictureType }> {
  const res = resolution && OPENAI_IMAGE_SIZES[resolution] ? resolution : "1K";
  const ratio = aspectRatio && OPENAI_IMAGE_SIZES[res]![aspectRatio] ? aspectRatio : "1:1";
  const size = OPENAI_IMAGE_SIZES[res]![ratio]!;
  const authHeaders: Record<string, string> = secret ? { authorization: `Bearer ${secret}` } : {};
  let response: Response;
  if (refs.length) {
    const form = new FormData();
    form.set("model", model);
    form.set("prompt", prompt);
    form.set("size", size);
    form.set("n", "1");
    for (const [index, ref] of refs.entries()) {
      form.append("image[]", new Blob([new Uint8Array(ref.bytes)], { type: mimeOf(ref.type) }), `reference-${index + 1}.${ref.type}`);
    }
    if (mask) form.set("mask", new Blob([new Uint8Array(mask)], { type: "image/png" }), "mask.png");
    response = await netFetch(`${baseUrl}/images/edits`, { method: "POST", headers: authHeaders, body: form, signal });
  } else {
    response = await netFetch(`${baseUrl}/images/generations`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders },
      body: JSON.stringify({ model, prompt, n: 1, size }),
      signal,
    });
  }
  const body = (await response.json().catch(() => ({}))) as { data?: { b64_json?: unknown; url?: unknown }[]; error?: unknown };
  if (!response.ok) throwProviderHttpError(provider, response.status, body);
  return decodeImagePayload(body.data?.[0], baseUrl, authHeaders, signal, provider.name);
}

async function runGeminiImages(
  provider: CustomProvider,
  baseUrl: string,
  model: string,
  prompt: string,
  aspectRatio: string | undefined,
  resolution: string | undefined,
  refs: { file: string; bytes: Buffer; type: PictureType }[],
  secret: string | undefined,
  signal: AbortSignal,
): Promise<{ bytes: Buffer; type: PictureType }> {
  const endpoint = geminiGenerateContentUrl(baseUrl, model);
  const googleNative = provider.api === "google-generative-ai" || new URL(endpoint).hostname.endsWith("googleapis.com");
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(secret ? (googleNative ? { "x-goog-api-key": secret } : { authorization: `Bearer ${secret}`, "x-goog-api-key": secret }) : {}),
  };
  const imageConfig: Record<string, string> = {
    ...(aspectRatio ? { aspectRatio } : {}),
    ...(resolution ? { imageSize: resolution } : {}),
  };
  const parts: Record<string, unknown>[] = [
    { text: prompt },
    ...refs.map((ref) => ({ inlineData: { mimeType: mimeOf(ref.type), data: ref.bytes.toString("base64") } })),
  ];
  const response = await netFetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({
      contents: [{ role: "user", parts }],
      generationConfig: {
        responseModalities: ["TEXT", "IMAGE"],
        ...(Object.keys(imageConfig).length ? { imageConfig } : {}),
      },
    }),
    signal,
  });
  const body = (await response.json().catch(() => ({}))) as {
    candidates?: { content?: { parts?: { thought?: unknown; text?: unknown; inlineData?: { data?: unknown; mimeType?: unknown } }[] }; finishReason?: unknown }[];
    promptFeedback?: { blockReason?: unknown };
    error?: unknown;
  };
  if (!response.ok) throwProviderHttpError(provider, response.status, body);
  const replyParts = (body.candidates ?? []).flatMap((candidate) => candidate.content?.parts ?? []);
  const inline = replyParts.filter((part) => !part.thought && typeof part.inlineData?.data === "string" && part.inlineData.data).at(-1)?.inlineData;
  if (!inline || typeof inline.data !== "string") {
    const reason = body.promptFeedback?.blockReason ?? body.candidates?.[0]?.finishReason;
    const said = replyParts
      .filter((part) => !part.thought && typeof part.text === "string")
      .map((part) => part.text as string)
      .join(" ")
      .trim();
    const detail = reason && reason !== "STOP" ? ` (${String(reason)})` : "";
    throw new EngineError("failed", `${provider.name} returned no picture${detail}${said ? `: ${said.slice(0, 300)}` : ""}`);
  }
  const bytes = Buffer.from(inline.data, "base64");
  const type = pictureType(bytes);
  if (!type) throw new EngineError("failed", `${provider.name} returned an unsupported picture format`);
  return { bytes, type };
}

async function runOpenRouterImages(
  provider: CustomProvider,
  baseUrl: string,
  model: string,
  prompt: string,
  aspectRatio: string | undefined,
  resolution: string | undefined,
  refs: { file: string; bytes: Buffer; type: PictureType }[],
  secret: string | undefined,
  signal: AbortSignal,
): Promise<{ bytes: Buffer; type: PictureType }> {
  const authHeaders: Record<string, string> = secret ? { authorization: `Bearer ${secret}` } : {};
  const response = await netFetch(`${baseUrl}/images`, {
    method: "POST",
    headers: { "content-type": "application/json", ...authHeaders },
    body: JSON.stringify({
      model,
      prompt,
      ...(resolution ? { resolution } : {}),
      ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
      ...(refs.length
        ? { input_references: refs.map((ref) => ({ type: "image_url", image_url: { url: `data:${mimeOf(ref.type)};base64,${ref.bytes.toString("base64")}` } })) }
        : {}),
    }),
    signal,
  });
  const body = (await response.json().catch(() => ({}))) as { data?: { b64_json?: unknown; url?: unknown }[]; error?: unknown };
  if (!response.ok) throwProviderHttpError(provider, response.status, body);
  return decodeImagePayload(body.data?.[0], baseUrl, authHeaders, signal, provider.name);
}

/** Extracts an image payload (data URI, base64, or URL) from an OpenAI Chat Completions response. */
function extractChatImageRef(message: Record<string, unknown> | undefined): { b64_json?: string; url?: string } | undefined {
  if (!message) return undefined;
  // 1. OpenRouter / Gemini-via-OpenAI `message.images` array.
  if (Array.isArray(message.images)) {
    for (const item of message.images) {
      if (!item || typeof item !== "object") continue;
      const rec = item as { b64_json?: unknown; url?: unknown; image_url?: { url?: unknown } };
      if (typeof rec.b64_json === "string" && rec.b64_json.trim()) return { b64_json: rec.b64_json.trim() };
      const url = typeof rec.image_url?.url === "string" ? rec.image_url.url.trim() : typeof rec.url === "string" ? rec.url.trim() : undefined;
      if (url) return { url };
    }
  }
  // 2. Multimodal `message.content` array parts.
  if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (!part || typeof part !== "object") continue;
      const rec = part as { type?: unknown; image_url?: { url?: unknown }; url?: unknown; b64_json?: unknown; source?: { data?: unknown } };
      if (typeof rec.b64_json === "string" && rec.b64_json.trim()) return { b64_json: rec.b64_json.trim() };
      if (typeof rec.source?.data === "string" && rec.source.data.trim()) return { b64_json: rec.source.data.trim() };
      const url = typeof rec.image_url?.url === "string" ? rec.image_url.url.trim() : typeof rec.url === "string" ? rec.url.trim() : undefined;
      if (url) return { url };
    }
  }
  // 3. String `message.content` (common on NewAPI / OneAPI relays wrapping Gemini Image or GPT-4o Image).
  if (typeof message.content === "string" && message.content.trim()) {
    const text = message.content;
    const dataUri = /data:image\/(?:png|jpe?g|webp);base64,[A-Za-z0-9+/=\s]+/i.exec(text);
    if (dataUri?.[0]) return { url: dataUri[0].replace(/\s+/g, "") };
    const markdownImage = /!\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/i.exec(text);
    if (markdownImage?.[1]) return { url: markdownImage[1] };
    const directImageUrl = /https?:\/\/[^\s<>"')]+?\.(?:png|jpe?g|webp)(?:\?[^\s<>"')]*)?/i.exec(text);
    if (directImageUrl?.[0]) return { url: directImageUrl[0] };
    const anyUrl = /https?:\/\/[^\s<>"')]+/i.exec(text);
    if (anyUrl?.[0]) return { url: anyUrl[0] };
  }
  return undefined;
}

async function runOpenAiChatImages(
  provider: CustomProvider,
  baseUrl: string,
  model: string,
  prompt: string,
  aspectRatio: string | undefined,
  resolution: string | undefined,
  refs: { file: string; bytes: Buffer; type: PictureType }[],
  secret: string | undefined,
  signal: AbortSignal,
): Promise<{ bytes: Buffer; type: PictureType }> {
  const authHeaders: Record<string, string> = secret ? { authorization: `Bearer ${secret}` } : {};
  const promptText = [prompt, aspectRatio ? `Aspect ratio: ${aspectRatio}` : undefined, resolution ? `Resolution: ${resolution}` : undefined].filter(Boolean).join("\n");
  const content = refs.length
    ? [{ type: "text", text: promptText }, ...refs.map((ref) => ({ type: "image_url", image_url: { url: `data:${mimeOf(ref.type)};base64,${ref.bytes.toString("base64")}` } }))]
    : promptText;
  const send = (withModalities: boolean) =>
    netFetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders },
      body: JSON.stringify({
        model,
        stream: false,
        ...(withModalities ? { modalities: ["image", "text"] } : {}),
        messages: [{ role: "user", content }],
      }),
      signal,
    });
  let response = await send(true);
  let body = (await response.json().catch(() => ({}))) as { choices?: { message?: Record<string, unknown> }[]; error?: unknown };
  // Some strict OpenAI-compatible relays reject the `modalities` field with 400; retry once without it.
  if (response.status === 400 && /modalit/i.test(errorMessage(body, ""))) {
    response = await send(false);
    body = (await response.json().catch(() => ({}))) as { choices?: { message?: Record<string, unknown> }[]; error?: unknown };
  }
  if (!response.ok) throwProviderHttpError(provider, response.status, body);
  const extracted = extractChatImageRef(body.choices?.[0]?.message);
  if (!extracted) throw new EngineError("failed", `${provider.name} returned no picture in its chat reply`);
  return decodeImagePayload(extracted, baseUrl, authHeaders, signal, provider.name);
}

function modelChoiceSchema(models: readonly { id: string; name?: string }[]): TSchema {
  const literals = models.map((item) => Type.Literal(item.id, item.name && item.name !== item.id ? { title: item.name } : undefined));
  if (literals.length === 1) return Type.Optional(literals[0]!);
  return Type.Union(literals, { default: models[0]!.id });
}

function uniqueStrings(values: readonly string[], fallback: readonly string[]): string[] {
  const set = [...new Set(values.filter(Boolean))];
  return set.length ? set : [...fallback];
}

/** `<id> image`: image generation for all models on a custom provider configured with `image` usage. */
export function customImageEntry(provider: CustomProvider, models: CustomImageModelSpec[], key: () => string | undefined): Entry {
  const byId = new Map(models.map((item) => [item.id, item]));
  const ratios = uniqueStrings(
    models.flatMap((item) => item.usage.aspectRatios ?? []),
    CUSTOM_IMAGE_ASPECT_RATIOS,
  );
  const resolutions = uniqueStrings(
    models.flatMap((item) => item.usage.resolutions ?? []),
    CUSTOM_IMAGE_RESOLUTIONS,
  );
  const maxImages = Math.max(...models.map((item) => item.usage.maxReferenceImages ?? 8));
  const supportsMask = maxImages > 0 && models.some((item) => item.usage.protocol === "openai-images");
  const allOf =
    models.length > 1
      ? models.flatMap((item, index) => {
          const refLimit = item.usage.maxReferenceImages ?? 8;
          const forbidden: string[] = [];
          if (maxImages > 0 && refLimit === 0) forbidden.push("images");
          if (supportsMask && (refLimit === 0 || item.usage.protocol !== "openai-images")) forbidden.push("mask");
          const properties: Record<string, unknown> = {};
          if (item.usage.aspectRatios?.length) properties.aspectRatio = { enum: item.usage.aspectRatios };
          if (item.usage.resolutions?.length) properties.resolution = { enum: item.usage.resolutions };
          if (refLimit > 0) properties.images = { maxItems: refLimit };
          const when = index === 0 ? { properties: { model: { const: item.id } } } : { properties: { model: { const: item.id } }, required: ["model"] };
          return [
            ...(Object.keys(properties).length
              ? [
                  {
                    if: when,
                    // oxlint-disable-next-line unicorn/no-thenable
                    then: { properties },
                  },
                ]
              : []),
            ...forbidden.map((key) => ({
              if: when,
              // oxlint-disable-next-line unicorn/no-thenable
              then: { not: { required: [key] } },
            })),
          ];
        })
      : undefined;
  return defineEntry({
    name: `${provider.id.replaceAll("-", "_")}_image`,
    command: [provider.id, "image"],
    summary: `Make a picture with ${provider.name}, a provider you added`,
    description: `Draws with an image model configured on ${provider.name}. Saves the picture in the project's .ohmygame/media/${provider.id}/.`,
    risk: "paid",
    scope: "project",
    provides: "image",
    positional: ["prompt"],
    input: Type.Object(
      {
        prompt: Type.String({ minLength: 1, description: "What to draw" }),
        model: modelChoiceSchema(models),
        aspectRatio: Type.Optional(Type.Union(ratios.map((ratio) => Type.Literal(ratio)), { description: "1:1 when left out" })),
        resolution: Type.Optional(Type.Union(resolutions.map((res) => Type.Literal(res)), { description: "1K when left out" })),
        ...(maxImages > 0 ? { images: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: maxImages, description: "Reference pictures in the project" })) } : {}),
        ...(supportsMask ? { mask: Type.Optional(Type.String({ minLength: 1, description: "PNG mask in the project whose transparent area gets redrawn (with images)" })) } : {}),
      },
      ...(allOf ? [{ allOf }] : []),
    ),
    async run(input, context) {
      const cwd = context.cwd ?? process.cwd();
      const root = await projectRoot(cwd);
      const modelId = (input.model as string | undefined) ?? models[0]!.id;
      const spec = byId.get(modelId);
      if (!spec) throw new EngineError("not_found", `${provider.name} has no image model ${modelId}`);
      const allowedRatios = spec.usage.aspectRatios;
      if (input.aspectRatio && allowedRatios?.length && !allowedRatios.includes(input.aspectRatio)) {
        throw new EngineError("invalid_input", `${provider.id}/${modelId} takes aspect ratio ${allowedRatios.join(", ")}, not ${input.aspectRatio}.`);
      }
      const allowedRes = spec.usage.resolutions;
      if (input.resolution && allowedRes?.length && !allowedRes.includes(input.resolution)) {
        throw new EngineError("invalid_input", `${provider.id}/${modelId} takes resolution ${allowedRes.join(", ")}, not ${input.resolution}.`);
      }
      const refLimit = spec.usage.maxReferenceImages ?? 8;
      const rawImages = (input as { images?: string[] }).images;
      const rawMask = (input as { mask?: string }).mask;
      if (rawImages?.length && rawImages.length > refLimit) {
        throw new EngineError("invalid_input", refLimit ? `${provider.id}/${modelId} takes up to ${refLimit} reference picture${refLimit === 1 ? "" : "s"}.` : `${provider.id}/${modelId} takes no reference pictures.`);
      }
      if (rawMask && !rawImages?.length) {
        throw new EngineError("invalid_input", "mask needs at least one picture in images");
      }
      if (rawMask && spec.usage.protocol !== "openai-images") {
        throw new EngineError("invalid_input", `${provider.id}/${modelId} does not support edit masks.`);
      }
      const [refs, mask] = await Promise.all([readReferencePictures(rawImages, cwd, root), readMask(rawMask, cwd, root)]);
      const baseUrl = (spec.usage.baseUrl ?? provider.url).replace(/\/+$/, "");
      const secret = key();
      const signal = AbortSignal.any([context.signal, AbortSignal.timeout(IMAGE_TIMEOUT_MS)]);
      context.progress(`${provider.name} is drawing`);
      let result: { bytes: Buffer; type: PictureType };
      switch (spec.usage.protocol) {
        case "gemini-generate-content":
          result = await runGeminiImages(provider, baseUrl, modelId, input.prompt, input.aspectRatio, input.resolution, refs, secret, signal);
          break;
        case "openrouter-images":
          result = await runOpenRouterImages(provider, baseUrl, modelId, input.prompt, input.aspectRatio, input.resolution, refs, secret, signal);
          break;
        case "openai-chat-images":
          result = await runOpenAiChatImages(provider, baseUrl, modelId, input.prompt, input.aspectRatio, input.resolution, refs, secret, signal);
          break;
        default:
          result = await runOpenAiImages(provider, baseUrl, modelId, input.prompt, input.aspectRatio, input.resolution, refs, mask, secret, signal);
          break;
      }
      const file = path.join(root, ".ohmygame", "media", provider.id, `${safeFileSegment(modelId)}-${hashBytes(result.bytes)}.${result.type}`);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, result.bytes);
      return { text: `Drew it with ${provider.name} ${modelId}:`, data: { model: modelId }, files: [file] };
    },
  });
}

/** Polls an async video task until `onStatus` returns a final download URL or throws on failure/timeout. */
async function pollVideoJob(
  provider: CustomProvider,
  pollUrl: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  progress: (text: string) => void,
  onStatus: (body: Record<string, unknown>) => string | undefined,
): Promise<string> {
  const deadline = Date.now() + VIDEO_MAX_WAIT_MS;
  const pollMs = pollIntervalMs();
  let failures = 0;
  while (Date.now() < deadline) {
    if (signal.aborted) throw signal.reason ?? new EngineError("cancelled", "Cancelled");
    let statusRes: Response | undefined;
    let statusBody: Record<string, unknown>;
    try {
      statusRes = await netFetch(pollUrl, {
        headers,
        signal: AbortSignal.any([signal, AbortSignal.timeout(VIDEO_POLL_TIMEOUT_MS)]),
      });
      const parsed = (await statusRes.json().catch(() => ({}))) as Record<string, unknown>;
      if (!statusRes.ok) throwProviderHttpError(provider, statusRes.status, parsed);
      statusBody = parsed;
      failures = 0;
    } catch (cause) {
      if (signal.aborted) throw cause;
      if (statusRes && !statusRes.ok && statusRes.status !== 429 && statusRes.status < 500) throw cause;
      if (++failures >= MAX_POLL_FAILURES) throw cause;
      await wait(pollMs, signal);
      continue;
    }
    const downloadUrl = onStatus(statusBody);
    if (downloadUrl) return downloadUrl;
    progress(`${provider.name} is making the video`);
    await wait(pollMs, signal);
  }
  throw new EngineError("failed", `${provider.name} video generation timed out`);
}

async function runOpenRouterVideo(
  provider: CustomProvider,
  baseUrl: string,
  model: string,
  prompt: string,
  aspectRatio: string | undefined,
  resolution: string | undefined,
  seconds: number | undefined,
  refs: { file: string; bytes: Buffer; type: PictureType }[],
  mode: "frame" | "reference",
  secret: string | undefined,
  signal: AbortSignal,
  progress: (text: string) => void,
): Promise<Buffer> {
  const authHeaders: Record<string, string> = secret ? { authorization: `Bearer ${secret}` } : {};
  const dataItems = refs.map((ref) => ({ type: "image_url", image_url: { url: `data:${mimeOf(ref.type)};base64,${ref.bytes.toString("base64")}` } }));
  const references = !dataItems.length
    ? {}
    : mode === "frame"
      ? { frame_images: dataItems.slice(0, 2).map((item, index) => ({ ...item, frame_type: index === 0 ? "first_frame" : "last_frame" })) }
      : { input_references: dataItems };
  progress(`Sending to ${provider.name}`);
  const createRes = await netFetch(`${baseUrl}/videos`, {
    method: "POST",
    headers: { "content-type": "application/json", ...authHeaders },
    body: JSON.stringify({
      model,
      prompt,
      ...(seconds ? { duration: seconds } : {}),
      ...(resolution ? { resolution } : {}),
      ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
      ...references,
    }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(VIDEO_POLL_TIMEOUT_MS)]),
  });
  const created = (await createRes.json().catch(() => ({}))) as { id?: unknown; polling_url?: unknown; error?: unknown };
  if (!createRes.ok) throwProviderHttpError(provider, createRes.status, created);
  const jobId = typeof created.id === "string" && created.id.trim() ? created.id.trim() : undefined;
  const pollingUrl = typeof created.polling_url === "string" && /^https?:\/\//i.test(created.polling_url) ? created.polling_url : jobId ? `${baseUrl}/videos/${encodeURIComponent(jobId)}` : undefined;
  if (!jobId || !pollingUrl) throw new EngineError("failed", `${provider.name} returned no video job ID`);

  const contentUrl = await pollVideoJob(provider, pollingUrl, sameOrigin(pollingUrl, baseUrl) ? authHeaders : {}, signal, progress, (statusBody) => {
    const state = String(statusBody.status ?? "").toLowerCase();
    if (state === "completed" || state === "succeeded" || state === "success") {
      const unsigned = Array.isArray(statusBody.unsigned_urls) ? statusBody.unsigned_urls.find((item): item is string => typeof item === "string" && /^https?:\/\//i.test(item)) : undefined;
      return unsigned ?? (typeof statusBody.content_url === "string" && /^https?:\/\//i.test(statusBody.content_url) ? statusBody.content_url : `${baseUrl}/videos/${encodeURIComponent(jobId)}/content`);
    }
    if (["failed", "failure", "error", "expired", "cancelled", "canceled"].includes(state)) {
      throw new EngineError("failed", `${provider.name}: ${errorMessage(statusBody, `video generation ${state}`)}`);
    }
    return undefined;
  });
  progress("Downloading video");
  return downloadBytes(contentUrl, MAX_VIDEO, sameOrigin(contentUrl, baseUrl) ? authHeaders : {}, signal, provider.name);
}

async function runSeedanceVideo(
  provider: CustomProvider,
  baseUrl: string,
  model: string,
  prompt: string,
  aspectRatio: string | undefined,
  resolution: string | undefined,
  seconds: number | undefined,
  refs: { file: string; bytes: Buffer; type: PictureType }[],
  mode: "frame" | "reference",
  secret: string | undefined,
  signal: AbortSignal,
  progress: (text: string) => void,
): Promise<Buffer> {
  const authHeaders: Record<string, string> = secret ? { authorization: `Bearer ${secret}` } : {};
  const content: Record<string, unknown>[] = [
    { type: "text", text: prompt },
    ...refs.map((ref, index) => ({
      type: "image_url",
      image_url: { url: `data:${mimeOf(ref.type)};base64,${ref.bytes.toString("base64")}` },
      role: mode === "reference" ? "reference_image" : index === 0 ? "first_frame" : "last_frame",
    })),
  ];
  progress(`Sending to ${provider.name}`);
  const createRes = await netFetch(`${baseUrl}/contents/generations/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json", ...authHeaders },
    body: JSON.stringify({
      model,
      content,
      ...(resolution ? { resolution: resolution === "4K" ? "4k" : resolution } : {}),
      ...(aspectRatio ? { ratio: aspectRatio } : {}),
      ...(seconds ? { duration: seconds } : {}),
      generate_audio: true,
      watermark: false,
    }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(VIDEO_POLL_TIMEOUT_MS)]),
  });
  const created = (await createRes.json().catch(() => ({}))) as { id?: unknown; error?: unknown };
  if (!createRes.ok) throwProviderHttpError(provider, createRes.status, created);
  const taskId = typeof created.id === "string" && created.id.trim() ? created.id.trim() : undefined;
  if (!taskId) throw new EngineError("failed", `${provider.name} returned no task ID`);

  const videoUrl = await pollVideoJob(provider, `${baseUrl}/contents/generations/tasks/${encodeURIComponent(taskId)}`, authHeaders, signal, progress, (task) => {
    const state = String(task.status ?? "").toLowerCase();
    if (state === "succeeded" || state === "completed") {
      const found = (task.content as { video_url?: unknown } | undefined)?.video_url;
      if (typeof found !== "string" || !/^https?:\/\//i.test(found)) throw new EngineError("failed", `${provider.name} finished without a video URL`);
      return found;
    }
    if (["failed", "expired", "cancelled", "canceled"].includes(state)) {
      throw new EngineError("failed", `${provider.name}: ${errorMessage(task, `video generation ${state}`)}`);
    }
    return undefined;
  });
  progress("Downloading video");
  return downloadBytes(videoUrl, MAX_VIDEO, sameOrigin(videoUrl, baseUrl) ? authHeaders : {}, signal, provider.name);
}

/** `<id> video`: video generation for all models on a custom provider configured with `video` usage. */
export function customVideoEntry(provider: CustomProvider, models: CustomVideoModelSpec[], key: () => string | undefined): Entry {
  const byId = new Map(models.map((item) => [item.id, item]));
  const ratios = uniqueStrings(
    models.flatMap((item) => item.usage.aspectRatios ?? []),
    CUSTOM_VIDEO_ASPECT_RATIOS,
  );
  const resolutions = uniqueStrings(
    models.flatMap((item) => item.usage.resolutions ?? []),
    CUSTOM_VIDEO_RESOLUTIONS,
  );
  const durations = [...new Set(models.flatMap((item) => item.usage.durations ?? DEFAULT_VIDEO_DURATIONS))].sort((a, b) => a - b);
  const maxImages = Math.max(...models.map((item) => item.usage.maxReferenceImages ?? 4));
  const allOf =
    models.length > 1
      ? models.flatMap((item, index) => {
          const refLimit = item.usage.maxReferenceImages ?? 4;
          const forbidden: string[] = [];
          if (maxImages > 0 && refLimit === 0) forbidden.push("images", "imagesAs");
          const properties: Record<string, unknown> = {};
          if (item.usage.aspectRatios?.length) properties.aspectRatio = { enum: item.usage.aspectRatios };
          if (item.usage.resolutions?.length) properties.resolution = { enum: item.usage.resolutions };
          if (item.usage.durations?.length) properties.seconds = { enum: item.usage.durations };
          if (refLimit > 0) properties.images = { maxItems: refLimit };
          const when = index === 0 ? { properties: { model: { const: item.id } } } : { properties: { model: { const: item.id } }, required: ["model"] };
          return [
            ...(Object.keys(properties).length
              ? [
                  {
                    if: when,
                    // oxlint-disable-next-line unicorn/no-thenable
                    then: { properties },
                  },
                ]
              : []),
            ...forbidden.map((key) => ({
              if: when,
              // oxlint-disable-next-line unicorn/no-thenable
              then: { not: { required: [key] } },
            })),
          ];
        })
      : undefined;
  return defineEntry({
    name: `${provider.id.replaceAll("-", "_")}_video`,
    command: [provider.id, "video"],
    summary: `Make a video with ${provider.name}, a provider you added`,
    description: `Generates a video with a video model configured on ${provider.name}. Saves the clip in the project's .ohmygame/media/${provider.id}/.`,
    risk: "paid",
    scope: "project",
    provides: "video",
    positional: ["prompt"],
    input: Type.Object(
      {
        prompt: Type.String({ minLength: 1, description: "What happens in the video" }),
        model: modelChoiceSchema(models),
        aspectRatio: Type.Optional(Type.Union(ratios.map((ratio) => Type.Literal(ratio)), { description: "Width to height, e.g. 16:9" })),
        resolution: Type.Optional(Type.Union(resolutions.map((res) => Type.Literal(res)), { description: "e.g. 720p" })),
        seconds: Type.Optional(Type.Integer({ enum: durations, description: "Duration in seconds" })),
        ...(maxImages > 0
          ? {
              images: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: maxImages, description: "Reference pictures or first/last frames in the project" })),
              imagesAs: Type.Optional(Type.Union([Type.Literal("frame"), Type.Literal("reference")], { description: "frame: first/last frames; reference: style/subject references" })),
            }
          : {}),
      },
      ...(allOf ? [{ allOf }] : []),
    ),
    async run(input, context) {
      const cwd = context.cwd ?? process.cwd();
      const root = await projectRoot(cwd);
      const modelId = (input.model as string | undefined) ?? models[0]!.id;
      const spec = byId.get(modelId);
      if (!spec) throw new EngineError("not_found", `${provider.name} has no video model ${modelId}`);
      const allowedRatios = spec.usage.aspectRatios;
      if (input.aspectRatio && allowedRatios?.length && !allowedRatios.includes(input.aspectRatio)) {
        throw new EngineError("invalid_input", `${provider.id}/${modelId} takes aspect ratio ${allowedRatios.join(", ")}, not ${input.aspectRatio}.`);
      }
      const allowedRes = spec.usage.resolutions;
      if (input.resolution && allowedRes?.length && !allowedRes.includes(input.resolution)) {
        throw new EngineError("invalid_input", `${provider.id}/${modelId} takes resolution ${allowedRes.join(", ")}, not ${input.resolution}.`);
      }
      const allowedDurations = spec.usage.durations;
      if (input.seconds !== undefined && allowedDurations?.length && !allowedDurations.includes(input.seconds)) {
        throw new EngineError("invalid_input", `${provider.id}/${modelId} takes duration ${allowedDurations.join(", ")} seconds, not ${input.seconds}.`);
      }
      const refLimit = spec.usage.maxReferenceImages ?? 4;
      const rawImages = (input as { images?: string[] }).images;
      if (rawImages?.length && rawImages.length > refLimit) {
        throw new EngineError("invalid_input", refLimit ? `${provider.id}/${modelId} takes up to ${refLimit} reference picture${refLimit === 1 ? "" : "s"}.` : `${provider.id}/${modelId} takes no reference pictures.`);
      }
      const refs = await readReferencePictures(rawImages, cwd, root);
      const mode = (input as { imagesAs?: "frame" | "reference" }).imagesAs ?? spec.usage.referenceMode ?? (spec.usage.protocol === "seedance" ? "frame" : "reference");
      const baseUrl = (spec.usage.baseUrl ?? provider.url).replace(/\/+$/, "");
      const secret = key();
      const bytes =
        spec.usage.protocol === "seedance"
          ? await runSeedanceVideo(provider, baseUrl, modelId, input.prompt, input.aspectRatio, input.resolution, input.seconds, refs, mode, secret, context.signal, context.progress)
          : await runOpenRouterVideo(provider, baseUrl, modelId, input.prompt, input.aspectRatio, input.resolution, input.seconds, refs, mode, secret, context.signal, context.progress);
      const file = path.join(root, ".ohmygame", "media", provider.id, `${safeFileSegment(modelId)}-${hashBytes(bytes)}.mp4`);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, bytes);
      return { text: `Made a video with ${provider.name} ${modelId}:`, data: { model: modelId }, files: [file] };
    },
  });
}
