// OhMyGame's own media models, for `omg gen` when signed in: pictures from the relay's image models (included in your
// OhMyGame subscription, through the gateway's key). Their entry follows the account: `syncOhMyGameMedia` puts it in
// the catalog with the models the account has, or takes it out.
import path from "node:path";
import { Type } from "typebox";
import type { EntryCatalog } from "../core/catalog.ts";
import { defineEntry, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { netFetch, readResponseBytes, ResponseTooLargeError } from "../core/network.ts";
import { type Gateway, isImageModel, isRelayRefusal, relayError, type RelayModel } from "../gateway/module.ts";
import { projectRoot } from "../project/module.ts";
import { pictureType } from "../image/picture.ts";
import { MAX_PICTURE_BYTES, readReferencePictures, saveGeneratedPicture } from "./codex-image.ts";

const GROUP = "ohmygame-media";
/** The sizes OpenAI's image models take, by shape; other models get the shape as words. */
const SIZES: Record<string, string> = { "1:1": "1024x1024", "3:2": "1536x1024", "2:3": "1024x1536" };
const IMAGE_TIMEOUT_MS = 5 * 60_000;

/** The picture in an Images API answer: its base64, or its address (fetched, as pictures only). */
async function pictureFrom(answer: { data?: { b64_json?: unknown; url?: unknown }[] }, signal: AbortSignal): Promise<Buffer> {
  const first = answer.data?.[0];
  if (typeof first?.b64_json === "string" && first.b64_json) {
    if (first.b64_json.length > Math.ceil(MAX_PICTURE_BYTES / 3) * 4) throw new EngineError("failed", "The picture OhMyGame's relay sent is too large.");
    return Buffer.from(first.b64_json, "base64");
  }
  if (typeof first?.url === "string" && first.url.startsWith("https://")) {
    const response = await netFetch(first.url, { signal, redirect: "follow" });
    if (!response.ok) throw new EngineError("failed", `Couldn't download the picture (${response.status}).`);
    try {
      const bytes = await readResponseBytes(response, MAX_PICTURE_BYTES, "The picture OhMyGame's relay sent");
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    } catch (cause) {
      if (cause instanceof ResponseTooLargeError) throw new EngineError("failed", "The picture OhMyGame's relay sent is too large.");
      throw cause;
    }
  }
  throw new EngineError("failed", "OhMyGame's relay answered without a picture.");
}

function imageEntry(gateway: Gateway, models: string[]): Entry {
  return defineEntry({
    name: "ohmygame_image",
    command: ["ohmygame", "image"],
    summary: "Make a picture with OhMyGame's models, included in your OhMyGame subscription",
    description: `Draws with an image model OhMyGame's relay has for your subscription. Reference pictures (--images) go to its edits API. Saves the picture in the project's .ohmygame/media/ohmygame/.`,
    risk: "paid",
    scope: "project",
    provides: "image",
    positional: ["prompt"],
    input: Type.Object({
      prompt: Type.String({ minLength: 1, description: "What to draw" }),
      model: Type.Union(
        models.map((id) => Type.Literal(id, { title: id })),
        { default: models[0], description: "The relay's image model" },
      ),
      aspectRatio: Type.Optional(Type.Union(Object.keys(SIZES).map((ratio) => Type.Literal(ratio)), { description: "Width to height" })),
      images: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 8, description: "Reference pictures in the project" })),
    }),
    async cost(input) {
      return { model: input.model ?? models[0]!, free: false };
    },
    async run(input, context) {
      const cwd = context.cwd ?? process.cwd();
      const root = await projectRoot(cwd);
      const model = input.model ?? models[0]!;
      const given = await readReferencePictures(input.images, cwd, root);
      const size = input.aspectRatio ? SIZES[input.aspectRatio] : undefined;
      const signal = AbortSignal.any([context.signal, AbortSignal.timeout(IMAGE_TIMEOUT_MS)]);
      context.progress(`${model} is drawing`);
      let response: Response;
      if (given.length) {
        const form = new FormData();
        form.set("model", model);
        form.set("prompt", input.prompt);
        if (size) form.set("size", size);
        for (const picture of given) form.append("image[]", new Blob([picture.bytes], { type: picture.type === "jpg" ? "image/jpeg" : `image/${picture.type}` }), path.basename(picture.file));
        response = await gateway.relay("/images/edits", { method: "POST", body: form }, signal);
      } else {
        response = await gateway.relay("/images/generations", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, prompt: input.prompt, n: 1, ...(size ? { size } : {}) }) }, signal);
      }
      const answer = (await response.json().catch(() => undefined)) as { data?: { b64_json?: unknown; url?: unknown }[]; error?: unknown } | undefined;
      if (!response.ok) {
        const error = relayError(response.status, answer, gateway.accountUrl(), response.headers.get("retry-after"));
        const cause = answer?.error as { code?: unknown; type?: unknown } | undefined;
        const identifier = (value: unknown) => typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value) ? value : undefined;
        error.provider = { model, httpStatus: response.status, code: identifier(cause?.code), type: identifier(cause?.type), requestId: identifier(response.headers.get("x-request-id")) };
        throw error;
      }
      const bytes = await pictureFrom(answer ?? {}, signal);
      const type = pictureType(bytes);
      if (!type) throw new EngineError("failed", "OhMyGame's relay sent something that isn't a PNG, JPEG or WebP picture.");
      const file = await saveGeneratedPicture(root, "ohmygame", "image", bytes, type);
      return { text: `Drew it with ${model}, on your OhMyGame subscription:`, data: { model }, files: [file] };
    },
  });
}

const lastSyncedGeneration = new WeakMap<Gateway, number>();

/**
 * Puts OhMyGame's image entry in the catalog for the account signed in now, with the relay's image models. Signed out,
 * or nothing to offer: none. Preserves the existing entry across transient errors for the same gateway generation, and
 * ignores stale completions after sign-out or account switch.
 */
export async function syncOhMyGameMedia(
  catalog: EntryCatalog,
  gateway: Gateway,
  signal?: AbortSignal,
  options?: { models?: RelayModel[]; error?: unknown },
): Promise<string[]> {
  if (!gateway.signedIn()) {
    lastSyncedGeneration.delete(gateway);
    catalog.replaceGroup(GROUP, []);
    return [];
  }
  const generation = gateway.generation();
  const user = gateway.userId();
  const cloud = gateway.cloudUrl();
  const sameGeneration = lastSyncedGeneration.get(gateway) === generation;
  const existingImage = sameGeneration ? catalog.get("ohmygame_image") : undefined;

  const imageResult =
    options?.error !== undefined
      ? { ok: false as const, authLost: isRelayRefusal(options.error) }
      : options?.models !== undefined
        ? { ok: true as const, ids: options.models.filter(isImageModel).map((model) => model.id) }
        : await gateway.models(signal).then(
            (models) => ({ ok: true as const, ids: models.filter(isImageModel).map((model) => model.id) }),
            (cause: unknown) => ({ ok: false as const, authLost: isRelayRefusal(cause) }),
          );

  // Guard against sign-out or account switch mid-flight before updating the catalog.
  if (!gateway.signedIn() || gateway.generation() !== generation || gateway.userId() !== user || gateway.cloudUrl() !== cloud) {
    return [];
  }

  const nextImage = imageResult.ok ? (imageResult.ids.length ? imageEntry(gateway, imageResult.ids) : undefined) : imageResult.authLost ? undefined : existingImage;
  const entries = nextImage ? [nextImage] : [];
  const problems = catalog.replaceGroup(GROUP, entries);
  if (problems.length) throw new Error(problems.join("; "));
  lastSyncedGeneration.set(gateway, generation);
  return entries.map((entry) => entry.descriptor.name);
}
