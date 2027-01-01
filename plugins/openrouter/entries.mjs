// OpenRouter for OhMyGame Next, as the OhMyGame app runs it (openrouter-media.ts, image-adapters.ts, provider-videos.ts):
// pictures in one request to /images, videos as a job on /videos to poll, both on many providers' models. OpenRouter's
// models change often, so --model offers the app's preferred few, any other id goes in `other`, and `omg openrouter
// models` lists what OpenRouter has now. Requests carry OhMyGame's attribution (openrouter.ai/docs/app-attribution),
// as the app's did. The engine puts the key in; everything stays on openrouter.ai.
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const API = "https://openrouter.ai/api/v1";
const HEADERS = {
  authorization: "Bearer {{secret:apiKey}}",
  "HTTP-Referer": "https://ohmygame.ai/",
  "X-OpenRouter-Title": "OhMyGame",
  "X-OpenRouter-Categories": "game,native-app-builder",
};
const POLL_MS = 5000;
const REQUEST_TIMEOUT_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const POLL_FETCH = { timeoutMs: REQUEST_TIMEOUT_MS, retries: 3 };
const DOWNLOAD_FETCH = { timeoutMs: DOWNLOAD_TIMEOUT_MS, retries: 3 };
const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const RECEIPTS_DIR = "pending-tasks";
const HEX_KEY = /^[0-9a-f]{64}$/;

const IMAGE_MODELS = { "openai/gpt-image-2.5-flare": "GPT Image 2.5 Flare", "google/gemini-3.1-flash-image": "Gemini 3.1 Flash Image", "bytedance-seed/seedream-5-0-lite": "Seedream 5.0 Lite" };
const VIDEO_MODELS = { "bytedance/seedance-2.0-mini": "Seedance 2.0 Mini", "bytedance/seedance-2.5": "Seedance 2.5", "google/veo-3.1": "Veo 3.1" };
const ID = /^[a-z0-9][a-z0-9._-]*\/[a-zA-Z0-9._:-]+$/;

const wait = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason ?? new Error("Cancelled"));
    const onAbort = () => (clearTimeout(timer), reject(signal.reason ?? new Error("Cancelled")));
    const timer = setTimeout(() => (signal.removeEventListener("abort", onAbort), resolve()), ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
const strings = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === "string") : []);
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

const httpError = (status, text) => Object.assign(new Error(text), { status });

async function call(host, url, init = {}) {
  const response = await host.fetch(url.startsWith("https://") ? url : API + url, { timeoutMs: REQUEST_TIMEOUT_MS, ...init, headers: { ...HEADERS, ...init.headers }, signal: host.signal });
  if (response.ok) return response;
  const parsed = await response.json().catch(() => null);
  const body = parsed && typeof parsed === "object" ? parsed : {};
  if (response.status === 401 || response.status === 403) throw httpError(response.status, "OpenRouter turned the API key down. Check OpenRouter in Settings → Providers.");
  if (response.status === 402) throw httpError(response.status, "OpenRouter says the account has no credits left.");
  if (response.status === 429) throw httpError(response.status, "OpenRouter is limiting requests; try again in a minute.");
  const message = body.error?.message ?? body.message;
  throw httpError(response.status, `OpenRouter: ${typeof message === "string" && message.trim() ? message.trim() : `HTTP ${response.status}`}`);
}
const json = async (host, url, init) => {
  const parsed = await (await call(host, url, init)).json().catch(() => null);
  return parsed && typeof parsed === "object" ? parsed : {};
};

const MEDIA = {
  image: { part: "image_url", label: "PNG, JPEG or WebP pictures", maxBytes: 20 * 1024 * 1024, mimes: [[/\.png$/i, "image/png"], [/\.jpe?g$/i, "image/jpeg"], [/\.webp$/i, "image/webp"]] },
  video: { part: "video_url", label: "MP4, MOV or WebM videos", maxBytes: 50 * 1024 * 1024, mimes: [[/\.mp4$/i, "video/mp4"], [/\.mov$/i, "video/quicktime"], [/\.webm$/i, "video/webm"]] },
  audio: { part: "audio_url", label: "MP3, WAV, OGG or M4A audio", maxBytes: 20 * 1024 * 1024, mimes: [[/\.mp3$/i, "audio/mpeg"], [/\.wav$/i, "audio/wav"], [/\.ogg$/i, "audio/ogg"], [/\.m4a$/i, "audio/mp4"]] },
};

async function readMedia(host, file, kind = "image") {
  const spec = MEDIA[kind];
  const type = spec.mimes.find(([pattern]) => pattern.test(file))?.[1];
  if (!type) throw new Error(`OpenRouter takes ${spec.label}, not ${file}`);
  const bytes = await host.read(file);
  if (bytes.byteLength > spec.maxBytes) throw new Error(`${file} is over OpenRouter's ${Math.round(spec.maxBytes / (1024 * 1024))} MB limit`);
  return { part: spec.part, type, bytes, sha256: sha256(bytes) };
}

const toMediaRef = ({ part, type, bytes }) => ({ type: part, [part]: { url: `data:${type};base64,${Buffer.from(bytes).toString("base64")}` } });
const mediaRef = async (host, file, kind = "image") => toMediaRef(await readMedia(host, file, kind));

/** The model to run: `other` when given, else --model. */
function modelId(input, fallback) {
  const id = input.other ?? input.model ?? fallback;
  if (!ID.test(id)) throw new Error(`"${id}" isn't an OpenRouter model id (like google/veo-3.1); \`omg openrouter models\` lists them`);
  return id;
}

/** A video model as OpenRouter's catalog describes it, read as the app did. */
function videoModel(record) {
  const durations = (Array.isArray(record.supported_durations) ? record.supported_durations : []).filter((value) => Number.isInteger(value) && value >= 1 && value <= 30);
  const resolutions = strings(record.supported_resolutions);
  const aspectRatios = strings(record.supported_aspect_ratios);
  const reference = /reference|image-to-video/i.test(typeof record.description === "string" ? record.description : "");
  const modalities = strings(record.architecture?.input_modalities ?? record.supported_input_modalities);
  const supportsVideo = modalities.includes("video");
  const supportsAudio = modalities.includes("audio");
  return { id: record.id, name: record.name ?? record.id, durations, resolutions, aspectRatios, references: reference ? 9 : Math.min(2, strings(record.supported_frame_images).length), mode: reference ? "reference" : "frame", supportsVideo, supportsAudio };
}

const prompt = { type: "string", minLength: 1, description: "What to make" };
const other = { type: "string", description: "Any other OpenRouter model id, e.g. from `omg openrouter models`; takes the place of model" };
const refs = (max, description) => ({ type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: max, description });
const PAYS = "Your OpenRouter account pays per request at the model's price on openrouter.ai/models.";

export default [
  {
    name: "image",
    summary: "Make a picture with a model on OpenRouter",
    description: `Runs GPT Image, Gemini, Seedream and the other picture models on OpenRouter; for one not in --model, give its id as other (--options '{"other":"…"}'). Reference pictures go to models that take them. ${PAYS}`,
    risk: "paid",
    scope: "project",
    provides: "image",
    modelSource: "models",
    positional: ["prompt"],
    input: {
      type: "object",
      properties: {
        prompt,
        model: { anyOf: Object.entries(IMAGE_MODELS).map(([id, title]) => ({ const: id, title })), default: "openai/gpt-image-2.5-flare" },
        other,
        aspectRatio: { enum: ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"], description: "If the model takes it" },
        resolution: { enum: ["1K", "2K", "4K"], description: "If the model takes it" },
        images: refs(16, "Reference pictures in the project"),
      },
      required: ["prompt"],
    },
    async run(input, host) {
      const model = modelId(input, "openai/gpt-image-2.5-flare");
      host.progress("Sending to OpenRouter");
      const body = await json(host, "/images", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model,
          prompt: input.prompt,
          ...(input.resolution ? { resolution: input.resolution } : {}),
          ...(input.aspectRatio ? { aspect_ratio: input.aspectRatio } : {}),
          ...(input.images ? { input_references: await Promise.all(input.images.map((file) => mediaRef(host, file, "image"))) } : {}),
        }),
      });
      const result = body.data?.[0];
      const type = typeof result?.media_type === "string" ? result.media_type : "image/png";
      let bytes;
      if (typeof result?.b64_json === "string" && result.b64_json) bytes = Buffer.from(result.b64_json, "base64");
      else if (typeof result?.url === "string" && result.url.startsWith("https://")) {
        const sameOrigin = new URL(result.url).hostname === "openrouter.ai";
        const file = sameOrigin ? await call(host, result.url, DOWNLOAD_FETCH) : await host.fetch(result.url, { ...DOWNLOAD_FETCH, signal: host.signal });
        if (!file.ok) throw new Error(`Could not download OpenRouter's picture (HTTP ${file.status})`);
        bytes = await file.arrayBuffer();
      }
      else throw new Error("OpenRouter made no picture");
      const extension = type === "image/jpeg" ? "jpg" : type === "image/webp" ? "webp" : "png";
      await host.save(`${model.split("/").pop()}-${Date.now()}.${extension}`, bytes);
      return { text: `Made it with ${model} on OpenRouter:`, data: { model } };
    },
  },
  {
    name: "video",
    summary: "Make a video with a model on OpenRouter",
    description: `Runs Seedance, Veo and the other video models on OpenRouter; for one not in --model, give its id as other. Seconds, resolution and shape are checked against what OpenRouter says the model takes; the first of each when not given. Pictures are first and last frames, or references for models that keep their look (imagesAs). ${PAYS}`,
    risk: "paid",
    scope: "project",
    provides: "video",
    modelSource: "models",
    positional: ["prompt"],
    input: {
      type: "object",
      properties: {
        prompt: { ...prompt, description: "What happens, and how the camera moves" },
        model: { anyOf: Object.entries(VIDEO_MODELS).map(([id, title]) => ({ const: id, title })), default: "bytedance/seedance-2.0-mini" },
        other,
        images: refs(9, "The first frame and optionally the last, or reference pictures"),
        videos: refs(10, "Reference videos in the project, if the model takes them"),
        audios: refs(10, "Reference audio clips in the project, if the model takes them"),
        imagesAs: { enum: ["frame", "reference"], description: "frame: first and last frames; reference: the video keeps their look. As the model takes them when not given" },
        seconds: { type: "integer", minimum: 1, maximum: 30 },
        resolution: { type: "string", description: "e.g. 720p, if the model takes it" },
        aspectRatio: { type: "string", description: "e.g. 16:9, if the model takes it" },
      },
      required: ["prompt"],
    },
    async run(input, host) {
      const id = modelId(input, "bytedance/seedance-2.0-mini");
      const record = ((await json(host, "/videos/models", POLL_FETCH)).data ?? []).find((item) => item?.id === id);
      if (!record) throw new Error(`OpenRouter has no video model ${id}; \`omg openrouter models --kind video\` lists them`);
      const model = videoModel(record);
      const seconds = input.seconds ?? model.durations[0];
      const resolution = input.resolution ?? model.resolutions[0];
      const aspectRatio = input.aspectRatio ?? model.aspectRatios[0];
      if (!model.durations.includes(seconds)) throw new Error(`${model.name} makes ${model.durations.join(", ")} seconds`);
      if (!model.resolutions.includes(resolution)) throw new Error(`${model.name} makes ${model.resolutions.join(", ")}`);
      if (!model.aspectRatios.includes(aspectRatio)) throw new Error(`${model.name} takes ${model.aspectRatios.join(", ")}`);
      const pictures = input.images ?? [];
      const videos = input.videos ?? [];
      const audios = input.audios ?? [];
      if (videos.length && !model.supportsVideo) throw new Error(`${model.name} takes no reference videos`);
      if (audios.length && !model.supportsAudio) throw new Error(`${model.name} takes no reference audio`);
      const hasMediaRef = videos.length > 0 || audios.length > 0;
      const mode = hasMediaRef ? "reference" : (input.imagesAs ?? model.mode);
      if (pictures.length && !hasMediaRef && mode !== model.mode) throw new Error(`${model.name} takes pictures only as ${model.mode === "frame" ? "frames" : "references"}`);
      const most = mode === "frame" ? Math.min(2, model.references) : model.references;
      if (pictures.length > most) throw new Error(most ? `${model.name} takes up to ${most} picture${most === 1 ? "" : "s"} as ${mode === "frame" ? "frames" : "references"}` : `${model.name} takes no pictures`);
      const pictureItems = await Promise.all(pictures.map((file) => readMedia(host, file, "image")));
      const videoItems = await Promise.all(videos.map((file) => readMedia(host, file, "video")));
      const audioItems = await Promise.all(audios.map((file) => readMedia(host, file, "audio")));
      const allMedia = [...pictureItems, ...videoItems, ...audioItems];
      const key = sha256(
        canonical({
          project: host.project ?? "",
          entry: "video",
          model: id,
          prompt: input.prompt,
          duration: seconds,
          resolution,
          aspect_ratio: aspectRatio,
          mode,
          media: allMedia.map((item) => ({ part: item.part, type: item.type, sha256: item.sha256 })),
        }),
      );
      let saved = await loadReceipt(host, key, (entry) => typeof entry.id === "string" && entry.id.length > 0);
      for (;;) {
        const resumed = Boolean(saved);
        let jobId = saved?.id;
        saved = undefined;
        if (resumed) {
          host.progress("Resuming previous task...");
        } else {
          const allRefs = allMedia.map(toMediaRef);
          const references = !allRefs.length
            ? {}
            : mode === "frame"
              ? { frame_images: pictureItems.map((item, index) => ({ ...toMediaRef(item), frame_type: index === 0 ? "first_frame" : "last_frame" })) }
              : { input_references: allRefs };
          host.progress("Sending to OpenRouter");
          const created = await json(host, "/videos", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: id, prompt: input.prompt, duration: seconds, resolution, aspect_ratio: aspectRatio, ...references }),
          });
          if (typeof created.id !== "string" || !created.id) throw new Error("OpenRouter returned no video job");
          jobId = created.id;
          await saveReceipt(host, key, { id: jobId });
        }
        try {
          const job = `${API}/videos/${encodeURIComponent(jobId)}`;
          for (;;) {
            let status;
            try {
              status = await json(host, job, POLL_FETCH);
            } catch (cause) {
              if (cause.status === 404 || cause.status === 410) throw Object.assign(cause, { terminal: true });
              throw cause;
            }
            const state = String(status.status ?? "").toLowerCase();
            if (["completed", "succeeded", "success"].includes(state)) break;
            if (["failed", "failure", "error", "expired", "cancelled", "canceled"].includes(state))
              throw Object.assign(new Error(`OpenRouter: ${status.error?.message ?? status.error ?? `the video ${state}`}`), { terminal: true });
            host.progress("OpenRouter is making the video");
            await wait(POLL_MS, host.signal);
          }
          host.progress("Downloading");
          // Always from OpenRouter itself, whatever other address it gives, so the plugin needs no other host.
          const bytes = await (await call(host, `${job}/content`, DOWNLOAD_FETCH)).arrayBuffer();
          await host.save(`${id.split("/").pop()}-${Date.now()}.mp4`, bytes);
          await clearReceipt(host, key);
          return { text: `Made it with ${model.name} on OpenRouter:`, data: { model: id, job: jobId } };
        } catch (cause) {
          const stale = resumed && (cause.status === 404 || cause.status === 410);
          if (cause.terminal || stale) {
            await clearReceipt(host, key);
            if (resumed) continue;
          }
          throw cause;
        }
      }
    },
  },
  {
    name: "models",
    summary: "List the picture or video models OpenRouter has now",
    description: "Their ids go in `other` for `omg openrouter image` and `video`, or `omg gen image --options '{\"other\":\"…\"}'`.",
    risk: "read",
    scope: "global",
    input: {
      type: "object",
      properties: { kind: { enum: ["image", "video"], default: "image", description: "Picture or video models" } },
    },
    async run(input, host) {
      const kind = input.kind ?? "image";
      const records = (await json(host, kind === "video" ? "/videos/models" : "/images/models", POLL_FETCH)).data ?? [];
      const models = records
        .filter((record) => typeof record?.id === "string" && (kind === "video" || strings(record.architecture?.output_modalities).includes("image")))
        .map((record) => {
          if (kind === "video") {
            const info = videoModel(record);
            const properties = {
              ...(info.durations.length ? { seconds: { enum: info.durations, default: info.durations[0] } } : {}),
              ...(info.resolutions.length ? { resolution: { enum: info.resolutions, default: info.resolutions[0] } } : {}),
              ...(info.aspectRatios.length ? { aspectRatio: { enum: info.aspectRatios, default: info.aspectRatios[0] } } : {}),
              ...(info.references > 0 ? { images: { maxItems: info.references } } : { images: false }),
              ...(info.supportsVideo ? {} : { videos: false }),
              ...(info.supportsAudio ? {} : { audios: false }),
              ...(info.references > 0 ? {} : { imagesAs: false }),
            };
            return { ...info, title: info.name, ...(Object.keys(properties).length ? { properties } : {}) };
          }
          const references = strings(record.architecture?.input_modalities).includes("image");
          const name = record.name ?? record.id;
          return {
            id: record.id,
            name,
            title: name,
            references,
            ...(references ? {} : { properties: { images: false } }),
          };
        })
        .sort((left, right) => left.id.localeCompare(right.id));
      const line = (model) =>
        kind === "video" ? `${model.id}  ${model.name}  ${model.durations.join("/")} s, ${model.resolutions.join("/")}${model.references ? `, pictures as ${model.mode}s` : ""}` : `${model.id}  ${model.name}${model.references ? "  takes pictures" : ""}`;
      return { text: models.length ? models.map(line).join("\n") : `OpenRouter lists no ${kind} models.`, data: { models } };
    },
  },
];
