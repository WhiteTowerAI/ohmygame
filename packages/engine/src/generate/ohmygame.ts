// OhMyGame's own media models, for `omg gen` when signed in: pictures from the relay's image models (paid from the
// account's credits, through the gateway's key), and 3D from the cloud's free daily quota (Hyper3D Rodin, as the old
// app's src/daemon/cloud-models.ts). Their entries follow the account: `syncOhMyGameMedia` puts them in the catalog
// with the models the account has, or takes them out. Video needs the relay fork's own upload first: not yet.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import type { EntryCatalog } from "../core/catalog.ts";
import { defineEntry, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { type Gateway, relayError } from "../gateway/module.ts";
import { projectRoot } from "../project/module.ts";
import { pictureType } from "./codex-image.ts";

const GROUP = "ohmygame-media";
/** Relay models that draw pictures. */
const IMAGE_MODEL = /image|dall-e|seedream|flux|imagen|kolors/i;
/** The sizes OpenAI's image models take, by shape; other models get the shape as words. */
const SIZES: Record<string, string> = { "1:1": "1024x1024", "3:2": "1536x1024", "2:3": "1024x1536" };
const MAX_PICTURE = 32 * 1024 * 1024;
const MAX_MODEL = 100 * 1024 * 1024;
const IMAGE_TIMEOUT_MS = 5 * 60_000;
const JOB_TIMEOUT_MS = 25 * 60_000;

/** A model in the cloud's free catalog, as `GET /v1/cloud/catalog` lists it. */
export interface CloudModel {
  provider: string;
  id: string;
  name: string;
  capability: string;
  maxReferenceImages?: number;
  polycount?: { min: number; max: number; default: number };
}
interface CloudQuota {
  provider: string;
  capability: string;
  availability: "ready" | "sign_in_required" | "unavailable" | "personal_exhausted";
  message?: string;
  personal?: { limit: number | null; remaining: number | null; resetsAt?: string };
}
interface CloudJob {
  id: string;
  status: "queued" | "running" | "succeeded" | "failed" | "submission_unknown";
  pollAfterMs?: number;
  message?: string;
}

const stamp = () => new Date().toLocaleDateString("sv-SE");
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex").slice(0, 10);

async function cloudJson<T>(gateway: Gateway, rest: string, init: RequestInit = {}, signal?: AbortSignal): Promise<T> {
  const response = await gateway.cloud(rest, init, signal);
  const body = (await response.json().catch(() => undefined)) as { message?: unknown; error?: { message?: unknown } } | undefined;
  if (response.status === 401) throw new EngineError("auth_required", "OhMyGame's cloud didn't take the sign-in.", { next: "omg account login" });
  if (!response.ok) {
    const said = typeof body?.message === "string" ? body.message : typeof body?.error?.message === "string" ? body.error.message : "";
    throw new EngineError(response.status >= 500 ? "unavailable" : "failed", `OhMyGame's free 3D refused it (${response.status}${said ? `: ${said}` : ""}).`);
  }
  return body as T;
}

/** Project files given as references, read; none outside the project. */
async function references(files: string[] | undefined, cwd: string, root: string): Promise<{ file: string; bytes: Buffer; type: "png" | "jpg" | "webp" }[]> {
  return Promise.all(
    (files ?? []).map(async (file) => {
      const full = path.resolve(cwd, file);
      if (!full.startsWith(`${root}${path.sep}`)) throw new EngineError("invalid_input", `${file} is outside the project`);
      const bytes = await readFile(full).catch(() => {
        throw new EngineError("not_found", `No picture ${file}`);
      });
      const type = pictureType(bytes);
      if (!type) throw new EngineError("invalid_input", `${file} isn't a PNG, JPEG or WebP picture`);
      return { file, bytes, type };
    }),
  );
}

async function save(root: string, kind: string, bytes: Buffer, extension: string): Promise<string> {
  const file = path.join(root, ".ohmygame", "media", "ohmygame", `${kind}-${stamp()}-${hash(bytes)}.${extension}`);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, bytes);
  return file;
}

/** The picture in an Images API answer: its base64, or its address (fetched, as pictures only). */
async function pictureFrom(answer: { data?: { b64_json?: unknown; url?: unknown }[] }, signal: AbortSignal): Promise<Buffer> {
  const first = answer.data?.[0];
  if (typeof first?.b64_json === "string" && first.b64_json) {
    if (first.b64_json.length > Math.ceil(MAX_PICTURE / 3) * 4) throw new EngineError("failed", "The picture OhMyGame's relay sent is too large.");
    return Buffer.from(first.b64_json, "base64");
  }
  if (typeof first?.url === "string" && first.url.startsWith("https://")) {
    const response = await fetch(first.url, { signal, redirect: "follow" });
    if (!response.ok) throw new EngineError("failed", `Couldn't download the picture (${response.status}).`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > MAX_PICTURE) throw new EngineError("failed", "The picture OhMyGame's relay sent is too large.");
    return bytes;
  }
  throw new EngineError("failed", "OhMyGame's relay answered without a picture.");
}

function imageEntry(gateway: Gateway, models: string[]): Entry {
  return defineEntry({
    name: "ohmygame_image",
    command: ["ohmygame", "image"],
    summary: "Make a picture with OhMyGame's models, paid from your OhMyGame account's credits",
    description: `Draws with an image model OhMyGame's relay has for your account. Reference pictures (--images) go to its edits API. Saves the picture in the project's .ohmygame/media/ohmygame/. Credits are on your account; add more at account.ohmygame.ai.`,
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
      return { model: input.model ?? models[0]!, free: false, note: "Paid from your OhMyGame account's credits." };
    },
    async run(input, context) {
      const cwd = context.cwd ?? process.cwd();
      const root = await projectRoot(cwd);
      const model = input.model ?? models[0]!;
      const given = await references(input.images, cwd, root);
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
      if (!response.ok) throw relayError(response.status, answer);
      const bytes = await pictureFrom(answer ?? {}, signal);
      const type = pictureType(bytes);
      if (!type) throw new EngineError("failed", "OhMyGame's relay sent something that isn't a PNG, JPEG or WebP picture.");
      const file = await save(root, "image", bytes, type);
      return { text: `Drew it with ${model}, from your OhMyGame credits:`, data: { model }, files: [file] };
    },
  });
}

function threeDEntry(gateway: Gateway, models: CloudModel[]): Entry {
  const most = Math.max(1, ...models.map((model) => model.maxReferenceImages ?? 1));
  const quota = async (model: CloudModel, signal?: AbortSignal) => {
    const { quotas } = await cloudJson<{ quotas?: CloudQuota[] }>(gateway, "/v1/me/quotas", {}, signal);
    return quotas?.find((each) => each.provider === model.provider && each.capability === "3d");
  };
  const find = (id: string | undefined) => models.find((model) => model.id === (id ?? models[0]!.id))!;
  return defineEntry({
    name: "ohmygame_3d",
    command: ["ohmygame", "3d"],
    summary: "Make a 3D model from pictures with OhMyGame's free daily 3D",
    description: `Turns one to ${most} pictures of the same object into a GLB, with a model on OhMyGame's free daily quota (it takes pictures, not a prompt). Saves it in the project's .ohmygame/media/ohmygame/. It takes a few minutes.`,
    risk: "paid",
    scope: "project",
    provides: "3d",
    input: Type.Object({
      model: Type.Union(
        models.map((model) => Type.Literal(model.id, { title: model.name })),
        { default: models[0]!.id, description: "The free 3D model" },
      ),
      images: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: most, description: "Pictures of the object in the project, from its sides" }),
      polycount: Type.Optional(Type.Integer({ minimum: 500, maximum: 2_000_000, description: "About how many faces" })),
      pbr: Type.Optional(Type.Boolean({ description: "Physically based materials as well as the texture" })),
    }),
    async cost(input, context) {
      const model = find(input.model);
      const left = await quota(model, context.signal).catch(() => undefined);
      const remaining = left?.personal?.remaining;
      const limit = left?.personal?.limit;
      return {
        model: model.name,
        free: true,
        note: typeof remaining === "number" && typeof limit === "number" ? `Free: from OhMyGame's daily quota, ${remaining} of ${limit} left today.` : "Free: from OhMyGame's daily quota.",
      };
    },
    async run(input, context) {
      const cwd = context.cwd ?? process.cwd();
      const root = await projectRoot(cwd);
      const model = find(input.model);
      const given = await references(input.images, cwd, root);
      if (given.length > (model.maxReferenceImages ?? 1)) throw new EngineError("invalid_input", `${model.name} takes at most ${model.maxReferenceImages ?? 1} pictures.`);
      if (given.some((picture) => picture.type === "webp")) throw new EngineError("invalid_input", "The free 3D takes PNG or JPEG pictures, not WebP.");
      const polycount = input.polycount ?? model.polycount?.default;
      if (model.polycount && polycount !== undefined && (polycount < model.polycount.min || polycount > model.polycount.max))
        throw new EngineError("invalid_input", `${model.name} makes ${model.polycount.min} to ${model.polycount.max} faces.`);
      const left = await quota(model, context.signal);
      if (left && left.availability !== "ready") throw new EngineError("failed", left.message ?? (left.availability === "personal_exhausted" ? "Today's free 3D is used up; it comes back tomorrow." : "OhMyGame's free 3D isn't available right now."), { retryable: false });
      const signal = AbortSignal.any([context.signal, AbortSignal.timeout(JOB_TIMEOUT_MS)]);
      const body = JSON.stringify({
        provider: model.provider,
        modelId: model.id,
        images: given.map((picture) => ({ mediaType: picture.type === "jpg" ? "image/jpeg" : "image/png", data: picture.bytes.toString("base64") })),
        ...(polycount !== undefined ? { targetPolycount: polycount } : {}),
        texture: true,
        pbr: input.pbr ?? false,
      });
      // One key for the job: sent again after a lost answer, the cloud gives the same job, not a second one.
      const key = randomUUID();
      const create = () => cloudJson<CloudJob>(gateway, "/v1/cloud/3d/jobs", { method: "POST", headers: { "content-type": "application/json", "idempotency-key": key }, body }, signal);
      context.progress(`${model.name} is starting`);
      let job: CloudJob;
      try {
        job = await create();
      } catch (cause) {
        if (signal.aborted || (cause instanceof EngineError && cause.code !== "unavailable")) throw cause;
        job = await create();
      }
      const started = Date.now();
      while (job.status === "queued" || job.status === "running") {
        context.progress(`${model.name} is ${job.status === "queued" ? "waiting its turn" : "making it"} (${Math.round((Date.now() - started) / 1000)} s)`);
        await new Promise((resolve, reject) => {
          // As long as the cloud says, within a second and a minute.
          const timer = setTimeout(resolve, Math.max(1_000, Math.min(60_000, job.pollAfterMs ?? 5_000)));
          signal.addEventListener("abort", () => (clearTimeout(timer), reject(signal.reason)), { once: true });
        });
        job = await cloudJson<CloudJob>(gateway, `/v1/cloud/jobs/${encodeURIComponent(job.id)}`, {}, signal);
      }
      if (job.status !== "succeeded") throw new EngineError("failed", `${model.name} couldn't make it${job.message ? `: ${job.message}` : "."} The job stays on your account (${job.id}).`);
      const response = await gateway.cloud(`/v1/cloud/jobs/${encodeURIComponent(job.id)}/result`, {}, signal);
      if (!response.ok) throw new EngineError("failed", `Couldn't download the model (${response.status}).`);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (!bytes.length || bytes.length > MAX_MODEL) throw new EngineError("failed", bytes.length ? "The model is too large." : "The model came empty.");
      if (bytes.subarray(0, 4).toString("latin1") !== "glTF") throw new EngineError("failed", "What came back isn't a GLB model.");
      const file = await save(root, "model", bytes, "glb");
      return { text: `Made it with ${model.name}, on OhMyGame's free daily quota:`, data: { model: model.id, job: job.id }, files: [file] };
    },
  });
}

/**
 * Puts OhMyGame's media entries in the catalog for the account signed in now, with the models it has: the relay's
 * image models, the cloud's free 3D models with quota left to use. Signed out, or nothing to offer: none. Returns the
 * entries' names.
 */
export async function syncOhMyGameMedia(catalog: EntryCatalog, gateway: Gateway, signal?: AbortSignal): Promise<string[]> {
  if (!gateway.signedIn()) {
    catalog.replaceGroup(GROUP, []);
    return [];
  }
  const [images, threeD] = await Promise.all([
    gateway.models(signal).then(
      (models) => models.map((model) => model.id).filter((id) => IMAGE_MODEL.test(id) && !/video/i.test(id)),
      () => [] as string[],
    ),
    Promise.all([cloudJson<{ models?: CloudModel[] }>(gateway, "/v1/cloud/catalog", {}, signal), cloudJson<{ quotas?: CloudQuota[] }>(gateway, "/v1/me/quotas", {}, signal)]).then(
      ([listed, { quotas }]) => (listed.models ?? []).filter((model) => model.capability === "3d" && quotas?.some((quota) => quota.provider === model.provider && quota.availability !== "unavailable")),
      () => [] as CloudModel[],
    ),
  ]);
  const entries = [...(images.length ? [imageEntry(gateway, images)] : []), ...(threeD.length ? [threeDEntry(gateway, threeD)] : [])];
  const problems = catalog.replaceGroup(GROUP, entries);
  if (problems.length) throw new Error(problems.join("; "));
  return entries.map((entry) => entry.descriptor.name);
}
