// fal.ai for OhMyGame Next: one entry per kind of media, each with a few of fal.ai's models. Every model goes through
// fal.ai's queue: submit, follow its status, read the result, download the file. The engine adds the key to requests
// for queue.fal.run; this code only writes the placeholder. Requests follow each model's schema on fal.ai
// (fal.ai/models/<id>/api).
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const QUEUE = "https://queue.fal.run/";
const KEY = { authorization: "Key {{secret:apiKey}}" };
const POLL_MS = 2000;
const REQUEST_TIMEOUT_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const POLL_FETCH = { timeoutMs: REQUEST_TIMEOUT_MS, retries: 3 };
const DOWNLOAD_FETCH = { timeoutMs: DOWNLOAD_TIMEOUT_MS, retries: 3 };
const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const RECEIPTS_DIR = "pending-tasks";
const HEX_KEY = /^[0-9a-f]{64}$/;

// FLUX takes named sizes rather than ratios.
const FLUX_SIZES = { "1:1": "square_hd", "4:3": "landscape_4_3", "3:4": "portrait_4_3", "16:9": "landscape_16_9", "9:16": "portrait_16_9" };
const NANO_RATIOS = ["21:9", "16:9", "3:2", "4:3", "5:4", "1:1", "4:5", "3:4", "2:3", "9:16"];
const IMAGE_MODELS = {
  "flux-schnell": { ratios: Object.keys(FLUX_SIZES), maxImages: 0 },
  "nano-banana": { ratios: NANO_RATIOS, maxImages: 8 },
};

const wait = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason ?? new Error("Cancelled"));
    const onAbort = () => (clearTimeout(timer), reject(signal.reason ?? new Error("Cancelled")));
    const timer = setTimeout(() => (signal.removeEventListener("abort", onAbort), resolve()), ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map((item) => (item === undefined ? "null" : canonical(item))).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const storeFile = (host, dir, key) =>
  typeof host.data === "string" && host.data && HEX_KEY.test(key) ? path.join(host.data, dir, `${key}.json`) : undefined;

async function readJson(file) {
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {}
  await rm(file, { force: true }).catch(() => {});
  return undefined;
}

async function writeJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`);
    for (let tries = 0; ; tries++) {
      try {
        await rename(temp, file);
        return;
      } catch (cause) {
        if (tries >= 10 || process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(cause?.code)) throw cause;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

async function loadReceipt(host, key, valid) {
  const file = storeFile(host, RECEIPTS_DIR, key);
  if (!file) return undefined;
  const found = await readJson(file);
  if (!found) return undefined;
  if (Number.isFinite(found.createdAt) && Date.now() - found.createdAt <= RECEIPT_TTL_MS && valid(found)) return found;
  await rm(file, { force: true }).catch(() => {});
  return undefined;
}

async function saveReceipt(host, key, receipt) {
  const file = storeFile(host, RECEIPTS_DIR, key);
  if (file) await writeJson(file, { ...receipt, createdAt: Date.now() }).catch(() => {});
}

async function clearReceipt(host, key) {
  const file = storeFile(host, RECEIPTS_DIR, key);
  if (file) await rm(file, { force: true }).catch(() => {});
}

/** fal.ai's message for a refused request. */
async function refusal(response) {
  const text = await response.text();
  let detail;
  try {
    detail = JSON.parse(text).detail;
  } catch {}
  const message = typeof detail === "string" ? detail : Array.isArray(detail) ? detail.map((item) => `${(item.loc ?? []).slice(1).join(".")}: ${item.msg}`).join("; ") : text.slice(0, 300);
  return Object.assign(new Error(`fal.ai HTTP ${response.status}: ${message || "request failed"}`), { status: response.status });
}

/** A picture in the project as the data URI fal.ai takes. */
async function dataUri(host, file) {
  const bytes = await host.read(file);
  const type = /\.jpe?g$/i.test(file) ? "image/jpeg" : /\.webp$/i.test(file) ? "image/webp" : "image/png";
  return `data:${type};base64,${Buffer.from(bytes).toString("base64")}`;
}

/** Runs `model` with `body` on fal.ai's queue and saves the file `pick` finds in its result as `name`. */
async function run(host, model, body, pick, name) {
  const key = sha256(canonical({ project: host.project ?? "", model, body }));
  let saved = await loadReceipt(host, key, (entry) => typeof entry.status_url === "string" && entry.status_url.startsWith(QUEUE) && typeof entry.response_url === "string" && entry.response_url.startsWith(QUEUE));
  for (;;) {
    const resumed = Boolean(saved);
    let request = saved;
    saved = undefined;
    if (resumed) {
      host.progress("Resuming previous task...");
    } else {
      host.progress("Sending to fal.ai");
      const submitted = await host.fetch(QUEUE + model, { method: "POST", timeoutMs: REQUEST_TIMEOUT_MS, headers: { ...KEY, "content-type": "application/json" }, body: JSON.stringify(body), signal: host.signal });
      if (!submitted.ok) throw await refusal(submitted);
      request = await submitted.json();
      if (!request.status_url?.startsWith(QUEUE) || !request.response_url?.startsWith(QUEUE)) throw new Error("fal.ai returned no request to follow");
      await saveReceipt(host, key, {
        ...(typeof request.request_id === "string" ? { request_id: request.request_id } : {}),
        status_url: request.status_url,
        response_url: request.response_url,
        ...(request.cancel_url?.startsWith(QUEUE) ? { cancel_url: request.cancel_url } : {}),
      });
    }
    try {
      try {
        for (;;) {
          const status = await host.fetch(request.status_url, { ...POLL_FETCH, headers: KEY, signal: host.signal });
          if (!status.ok) {
            const error = await refusal(status);
            if (status.status === 404 || status.status === 410) throw Object.assign(error, { terminal: true });
            throw error;
          }
          const state = await status.json();
          if (state.status === "COMPLETED") break;
          if (state.status !== "IN_QUEUE" && state.status !== "IN_PROGRESS") throw Object.assign(new Error(`fal.ai says ${state.status}`), { terminal: true });
          host.progress(state.status === "IN_QUEUE" ? `Waiting in fal.ai's queue${typeof state.queue_position === "number" ? ` (${state.queue_position} ahead)` : ""}` : "fal.ai is working");
          await wait(POLL_MS, host.signal);
        }
      } catch (cause) {
        // Stopped here: take it off fal.ai's queue too, so it isn't paid for.
        if (host.signal.aborted && request.cancel_url?.startsWith(QUEUE)) {
          const cancelled = await host.fetch(request.cancel_url, { method: "PUT", signal: null, timeoutMs: 10_000, headers: KEY }).catch(() => undefined);
          if (cancelled?.ok) await clearReceipt(host, key);
        }
        throw cause;
      }
      const answer = await host.fetch(request.response_url, { ...POLL_FETCH, headers: KEY, signal: host.signal });
      if (!answer.ok) {
        const error = await refusal(answer);
        if (answer.status === 404 || answer.status === 410) throw Object.assign(error, { terminal: true });
        throw error;
      }
      const url = pick(await answer.json());
      if (typeof url !== "string" || !url.startsWith("https://")) throw Object.assign(new Error("fal.ai returned no file"), { terminal: true });
      host.progress("Downloading");
      const file = await host.fetch(url, { ...DOWNLOAD_FETCH, signal: host.signal });
      if (!file.ok) throw Object.assign(new Error(`Could not download fal.ai's file (HTTP ${file.status})`), { status: file.status });
      const extension = (/\.([a-z0-9]{2,4})(?:\?|$)/i.exec(url)?.[1] ?? "bin").toLowerCase();
      await host.save(`${name}-${Date.now()}.${extension}`, await file.arrayBuffer());
      await clearReceipt(host, key);
      return { text: `Made it with fal.ai ${model}:`, data: { model } };
    } catch (cause) {
      const stale = resumed && (cause.status === 404 || cause.status === 410);
      if (cause.terminal || stale) {
        await clearReceipt(host, key);
        if (resumed) continue;
      }
      throw cause;
    }
  }
}

const prompt = { type: "string", minLength: 1, description: "What to make" };
const images = (max, description) => ({ type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: max, description });
const PAYS = "Your fal.ai account pays per request; see the price on the model's page at fal.ai/models.";

export default [
  {
    name: "image",
    summary: "Make a picture with fal.ai (FLUX schnell, Nano Banana)",
    description: `flux-schnell is fast and cheap; nano-banana follows long prompts and takes reference pictures. ${PAYS}`,
    risk: "paid",
    scope: "project",
    provides: "image",
    positional: ["prompt"],
    input: {
      type: "object",
      properties: {
        prompt,
        model: { enum: Object.keys(IMAGE_MODELS), default: "flux-schnell" },
        aspectRatio: { enum: NANO_RATIOS, description: "flux-schnell takes 1:1, 4:3, 3:4, 16:9 and 9:16" },
        images: images(IMAGE_MODELS["nano-banana"].maxImages, "Reference pictures in the project (nano-banana only)"),
      },
      required: ["prompt"],
      allOf: Object.entries(IMAGE_MODELS).map(([id, spec]) => ({
        if: { properties: { model: { const: id } }, required: ["model"] },
        // oxlint-disable-next-line unicorn/no-thenable
        then: {
          properties: {
            aspectRatio: { enum: spec.ratios },
            images: { maxItems: spec.maxImages },
          },
        },
      })),
    },
    async run(input, host) {
      if (input.model === "flux-schnell") {
        if (input.images) throw new Error("flux-schnell takes no reference pictures; use nano-banana");
        if (input.aspectRatio && !FLUX_SIZES[input.aspectRatio]) throw new Error(`flux-schnell takes ${Object.keys(FLUX_SIZES).join(", ")}`);
        return run(host, "fal-ai/flux/schnell", { prompt: input.prompt, image_size: FLUX_SIZES[input.aspectRatio ?? "1:1"], num_images: 1, output_format: "png" }, (out) => out.images?.[0]?.url, "flux");
      }
      const body = { prompt: input.prompt, num_images: 1, output_format: "png", ...(input.aspectRatio ? { aspect_ratio: input.aspectRatio } : {}) };
      if (!input.images) return run(host, "fal-ai/nano-banana", body, (out) => out.images?.[0]?.url, "nano-banana");
      const image_urls = await Promise.all(input.images.map((file) => dataUri(host, file)));
      return run(host, "fal-ai/nano-banana/edit", { ...body, image_urls }, (out) => out.images?.[0]?.url, "nano-banana");
    },
  },
  {
    name: "video",
    summary: "Make a video from a first frame with fal.ai (Kling O3)",
    description: `Give the first frame as the first picture, and optionally the last frame as the second. ${PAYS}`,
    risk: "paid",
    scope: "project",
    provides: "video",
    positional: ["prompt"],
    input: {
      type: "object",
      properties: {
        prompt: { ...prompt, description: "The motion and camera movement" },
        model: { enum: ["kling-o3"], default: "kling-o3" },
        images: images(2, "The first frame, then optionally the last, in the project"),
        seconds: { type: "integer", minimum: 3, maximum: 15, default: 5 },
      },
      required: ["prompt", "images"],
    },
    async run(input, host) {
      const [first, last] = await Promise.all(input.images.map((file) => dataUri(host, file)));
      const body = { prompt: input.prompt, image_url: first, duration: String(input.seconds), ...(last ? { end_image_url: last } : {}) };
      return run(host, "fal-ai/kling-video/o3/standard/image-to-video", body, (out) => out.video?.url, "kling");
    },
  },
  {
    name: "mesh",
    command: ["3d"],
    summary: "Make a 3D model (GLB) from a picture with fal.ai (TRELLIS)",
    description: `Turns one picture of an object, on a plain background, into a textured GLB. ${PAYS}`,
    risk: "paid",
    scope: "project",
    provides: "3d",
    positional: ["prompt"],
    input: {
      type: "object",
      properties: {
        prompt: { ...prompt, description: "Not used by TRELLIS; the picture decides" },
        model: { enum: ["trellis"], default: "trellis" },
        images: images(1, "The picture of the object, in the project"),
      },
      required: ["images"],
    },
    async run(input, host) {
      return run(host, "fal-ai/trellis", { image_url: await dataUri(host, input.images[0]) }, (out) => out.model_mesh?.url, "trellis");
    },
  },
  {
    name: "sound",
    summary: "Make a sound effect or music with fal.ai (Stable Audio)",
    description: `Up to 47 seconds, as WAV. ${PAYS}`,
    risk: "paid",
    scope: "project",
    provides: "audio",
    positional: ["prompt"],
    input: {
      type: "object",
      properties: {
        prompt: { ...prompt, description: "The sound or music, e.g. a coin pickup chime" },
        model: { enum: ["stable-audio"], default: "stable-audio" },
        seconds: { type: "integer", minimum: 1, maximum: 47, default: 10 },
      },
      required: ["prompt"],
    },
    async run(input, host) {
      return run(host, "fal-ai/stable-audio", { prompt: input.prompt, seconds_total: input.seconds }, (out) => out.audio_file?.url, "stable-audio");
    },
  },
];
