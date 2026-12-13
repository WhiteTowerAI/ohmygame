// fal.ai for OhMyGame Next: generators and tools for existing files. Every model goes through
// fal.ai's queue: submit, follow its status, read the result, download the file. The engine adds the key to requests
// for queue.fal.run; this code only writes the placeholder. Requests follow each model's schema on fal.ai
// (fal.ai/models/<id>/api).
const QUEUE = "https://queue.fal.run/";
const KEY = { authorization: "Key {{secret:apiKey}}" };
const POLL_MS = 2000;

// FLUX takes named sizes rather than ratios.
const FLUX_SIZES = { "1:1": "square_hd", "4:3": "landscape_4_3", "3:4": "portrait_4_3", "16:9": "landscape_16_9", "9:16": "portrait_16_9" };
const NANO_RATIOS = ["21:9", "16:9", "3:2", "4:3", "5:4", "1:1", "4:5", "3:4", "2:3", "9:16"];

const wait = (ms, signal) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), reject(signal.reason ?? new Error("Cancelled"))), { once: true });
  });

/** fal.ai's message for a refused request. */
async function refusal(response) {
  const text = await response.text();
  let detail;
  try {
    detail = JSON.parse(text).detail;
  } catch {}
  const message = typeof detail === "string" ? detail : Array.isArray(detail) ? detail.map((item) => `${(item.loc ?? []).slice(1).join(".")}: ${item.msg}`).join("; ") : text.slice(0, 300);
  return new Error(`fal.ai HTTP ${response.status}: ${message || "request failed"}`);
}

/** A picture in the project as the data URI fal.ai takes. */
async function dataUri(host, file) {
  const bytes = await host.read(file);
  const type = /\.jpe?g$/i.test(file) ? "image/jpeg" : /\.webp$/i.test(file) ? "image/webp" : "image/png";
  return `data:${type};base64,${Buffer.from(bytes).toString("base64")}`;
}

/** A single submission can produce one file or a whole set of layers. */
async function queued(host, model, body) {
  host.progress("Sending to fal.ai");
  const submitted = await host.fetch(QUEUE + model, { method: "POST", headers: { ...KEY, "content-type": "application/json" }, body: JSON.stringify(body), signal: host.signal });
  if (!submitted.ok) throw await refusal(submitted);
  const request = await submitted.json();
  if (!request.status_url?.startsWith(QUEUE) || !request.response_url?.startsWith(QUEUE)) throw new Error("fal.ai returned no request to follow");
  try {
    for (;;) {
      const status = await host.fetch(request.status_url, { headers: KEY, signal: host.signal });
      if (!status.ok) throw await refusal(status);
      const state = await status.json();
      if (state.status === "COMPLETED") break;
      if (state.status !== "IN_QUEUE" && state.status !== "IN_PROGRESS") throw new Error(`fal.ai says ${state.status}`);
      host.progress(state.status === "IN_QUEUE" ? `Waiting in fal.ai's queue${typeof state.queue_position === "number" ? ` (${state.queue_position} ahead)` : ""}` : "fal.ai is working");
      await wait(POLL_MS, host.signal);
    }
  } catch (cause) {
    // Stopped here: take it off fal.ai's queue too, so it isn't paid for.
    if (host.signal.aborted && request.cancel_url?.startsWith(QUEUE)) await host.fetch(request.cancel_url, { method: "PUT", headers: KEY }).catch(() => {});
    throw cause;
  }
  const answer = await host.fetch(request.response_url, { headers: KEY, signal: host.signal });
  if (!answer.ok) throw await refusal(answer);
  return answer.json();
}

async function download(host, url) {
  if (typeof url !== "string" || !url.startsWith("https://")) throw new Error("fal.ai returned no file");
  host.progress("Downloading");
  const file = await host.fetch(url, { signal: host.signal });
  if (!file.ok) throw new Error(`Could not download fal.ai's file (HTTP ${file.status})`);
  return file.arrayBuffer();
}

async function run(host, model, body, pick, name) {
  const url = pick(await queued(host, model, body));
  const bytes = await download(host, url);
  const extension = (/\.([a-z0-9]{2,4})(?:\?|$)/i.exec(url)?.[1] ?? "bin").toLowerCase();
  await host.save(`${name}-${Date.now()}.${extension}`, bytes);
  return { text: `Made it with fal.ai ${model}:`, data: { model } };
}

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

/** Collect and check every download before publishing the first layer. Never flatten or re-encode alpha. */
async function saveLayers(host, result) {
  const { images, has_nsfw_concepts: flagged } = result ?? {};
  if (flagged?.some(Boolean)) throw new Error("fal.ai blocked this layer set. No layers were saved.");
  if (!Array.isArray(images) || !images.length) throw new Error("fal.ai returned no layers");
  const layers = [];
  let total = 0;
  let dimensions;
  for (const layer of images) {
    host.signal.throwIfAborted();
    const png = Buffer.from(await download(host, layer?.url));
    total += png.length;
    if (total > 100 * 1024 * 1024) throw new Error("The layer set exceeds 100 MiB");
    if (png.length < 57 || !png.subarray(0, PNG.length).equals(PNG) || !png.readUInt32BE(16) || !png.readUInt32BE(20))
      throw new Error(`Layer ${layers.length + 1} is not a PNG`);
    const size = png.subarray(16, 24);
    if (dimensions && !dimensions.equals(size)) throw new Error("The layer dimensions don't match");
    dimensions = size;
    layers.push(png);
  }
  host.signal.throwIfAborted();
  const folder = `qwen-${crypto.randomUUID()}`;
  for (const [i, layer] of layers.entries()) await host.save(`${folder}/layer-${String(i + 1).padStart(2, "0")}.png`, layer);
  return layers.length;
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
        model: { enum: ["flux-schnell", "nano-banana"], default: "flux-schnell" },
        aspectRatio: { enum: NANO_RATIOS, description: "flux-schnell takes 1:1, 4:3, 3:4, 16:9 and 9:16" },
        images: images(8, "Reference pictures in the project (nano-banana only)"),
      },
      required: ["prompt"],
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
    name: "layers",
    summary: "Split an image into aligned PNG layers with Qwen-Image-Layered on fal.ai",
    description: `Uploads one project picture to fal.ai. Saves every layer in model order with its transparency. ${PAYS}`,
    risk: "paid",
    scope: "project",
    tool: { media: ["image"], title: { en: "Qwen layers · upload to fal (paid)", "zh-CN": "Qwen 智能拆层 · 上传至 fal（付费）" } },
    positional: ["file"],
    input: {
      type: "object",
      properties: {
        file: { type: "string", minLength: 1, description: "A PNG, JPEG or WebP picture in the project" },
        layers: { type: "integer", minimum: 1, maximum: 10, default: 4, description: "Number of layers to request" },
        prompt: { ...prompt, description: "Optional caption describing the source picture" },
      },
      required: ["file"],
    },
    examples: [{ input: { file: "art/scene.png", layers: 3 }, about: "Separate a scene into three PNG layers" }],
    async run(input, host) {
      if (!/\.(png|jpe?g|webp)$/i.test(input.file)) throw new Error("Qwen layers needs a PNG, JPEG or WebP picture");
      const model = "fal-ai/qwen-image-layered";
      const result = await queued(host, model, {
        image_url: await dataUri(host, input.file),
        num_layers: input.layers ?? 4,
        output_format: "png",
        ...(input.prompt ? { prompt: input.prompt } : {}),
      });
      const layers = await saveLayers(host, result);
      return { text: `Saved ${layers} PNG layer${layers === 1 ? "" : "s"} with Qwen-Image-Layered on fal.ai:`, data: { model, layers } };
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
