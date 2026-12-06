// Custom providers: a service the list doesn't have, by its address and the API it speaks. A language model one is
// written into Pi's models.json (its key named as a variable there, given through Pi's environment); an image one
// becomes an entry of the engine's own that calls its OpenAI-compatible Images API. Kept in <home>/providers.json.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { defineEntry, type Entry } from "./entry.ts";
import { EngineError } from "./errors.ts";
import { netFetch } from "./network.ts";
import { projectRoot } from "./project/paths.ts";

/** The APIs a custom provider may speak: three for language models (Pi's names), one for pictures. */
export const CUSTOM_APIS = ["openai-completions", "openai-responses", "anthropic-messages", "openai-images"] as const;
export type CustomApi = (typeof CUSTOM_APIS)[number];

export interface CustomProvider {
  id: string;
  name: string;
  /** Its API's address, with /v1 when the service has it. */
  url: string;
  api: CustomApi;
  models: string[];
}

const FILE = "providers.json";
/** Pi's own providers: a custom one by the same name would replace Pi's. */
const PI_PROVIDERS = new Set("amazon-bedrock ant-ling anthropic azure baseten cerebras cloudflare-ai-gateway cloudflare-workers-ai deepseek fireworks github-copilot google-vertex google groq huggingface kimi-coding meta minimax-cn minimax mistral moonshotai-cn moonshotai nvidia openai-codex openai opencode-go opencode openrouter qwen-token-plan-cn qwen-token-plan-individual-cn qwen-token-plan-individual qwen-token-plan radius together typesafe vercel-ai-gateway xai xiaomi-token-plan-ams xiaomi-token-plan-cn xiaomi-token-plan-sgp xiaomi zai-coding-cn zai".split(" "));

export const isImageApi = (api: CustomApi) => api === "openai-images";

/** The variable Pi reads a custom provider's key from. */
export const keyVariable = (id: string) => `OMG_PROVIDER_KEY_${id.toUpperCase().replaceAll("-", "_")}`;

export function readCustom(home: string): CustomProvider[] {
  const file = path.join(home, FILE);
  if (!existsSync(file)) return [];
  try {
    const stored = JSON.parse(readFileSync(file, "utf8")) as { version?: number; custom?: CustomProvider[] };
    return stored.version === 1 && Array.isArray(stored.custom) ? stored.custom : [];
  } catch {
    return [];
  }
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
}

/**
 * Saves the custom providers and puts the language model ones into Pi's models.json, leaving everything else there
 * as it is; `dropped` are ids written before that are no longer custom providers. A models.json that can't be read
 * is left alone and stops the change.
 */
export function saveCustom(home: string, custom: CustomProvider[], dropped: string[] = []): void {
  const piFile = path.join(home, "pi", "models.json");
  const models = readPiModels(home);
  const providers = { ...models.providers };
  for (const id of dropped) delete providers[id];
  for (const provider of custom) {
    delete providers[provider.id];
    if (isImageApi(provider.api)) continue;
    providers[provider.id] = { baseUrl: provider.url, api: provider.api, apiKey: `$${keyVariable(provider.id)}`, models: provider.models.map((id) => ({ id })) };
  }
  writeJson(piFile, { ...models, providers });
  writeJson(path.join(home, FILE), { version: 1, custom });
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
  writeJson(path.join(home, "pi", "models.json"), { ...models, providers });
}

/** An id for `name`, unlike the others and Pi's own providers. */
export function customId(name: string, taken: (id: string) => boolean): string {
  const base = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").replace(/^(\d)/, "p$1") || "custom";
  let id = PI_PROVIDERS.has(base) || base === OHMYGAME_PROVIDER ? `${base}-custom` : base;
  for (let n = 2; taken(id); n++) id = `${base}-${n}`;
  return id;
}

/** The models the service lists (`GET <url>/models`), for one added without naming them. */
export async function listModels(url: string, api: CustomApi, key: string | undefined, signal: AbortSignal): Promise<string[]> {
  const headers: Record<string, string> = api === "anthropic-messages" ? { "anthropic-version": "2023-06-01", ...(key ? { "x-api-key": key } : {}) } : key ? { authorization: `Bearer ${key}` } : {};
  const response = await netFetch(`${url.replace(/\/+$/, "")}/models`, { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = (await response.json()) as { data?: { id?: unknown }[] };
  const ids = (body.data ?? []).map((model) => model.id).filter((id): id is string => typeof id === "string" && id.length > 0);
  if (!ids.length) throw new Error("it lists none");
  return ids.slice(0, 100);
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
