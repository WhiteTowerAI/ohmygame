// Volcengine Ark for OhMyGame Next, as the OhMyGame app runs it (seedream-provider.ts, seedance-provider.ts and their
// models): Doubao Seedream pictures in one request, and Seedance videos as a task to poll. Seedance also runs on
// BytePlus ModelArk (Volcengine's international service, its own account and key) as Dreamina Seedance. The engine
// puts the key in for the API; downloads go without it. Sound is Doubao Speech (volcengine-tts-provider.ts,
// volcengine-seed-audio-provider.ts), a separate Volcengine product with its own key: speech synthesis 2.0 reads text
// in one of its voices, and Seed Audio makes speech, sound effects and music from one description.
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import VOICES from "./voices.mjs";

const POLL_MS = 5000;
const REQUEST_TIMEOUT_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const POLL_FETCH = { timeoutMs: REQUEST_TIMEOUT_MS, retries: 3 };
const DOWNLOAD_FETCH = { timeoutMs: DOWNLOAD_TIMEOUT_MS, retries: 3 };
const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const RECEIPTS_DIR = "pending-tasks";
const HEX_KEY = /^[0-9a-f]{64}$/;
const SERVICES = {
  ark: { api: "https://ark.cn-beijing.volces.com/api/v3", key: "{{secret:apiKey}}", secret: "apiKey", name: "Volcengine Ark" },
  byteplus: { api: "https://ark.ap-southeast.bytepluses.com/api/v3", key: "{{secret:byteplusKey}}", secret: "byteplusKey", name: "BytePlus ModelArk" },
};

const sizes = (...list) => Object.fromEntries(["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3", "21:9"].map((ratio, index) => [ratio, list[index]]));
const PRO = {
  "1K": sizes("1024x1024", "1152x864", "864x1152", "1424x800", "800x1424", "1248x832", "832x1248", "1568x672"),
  "2K": sizes("2048x2048", "2368x1776", "1776x2368", "2816x1584", "1584x2816", "2496x1664", "1664x2496", "3136x1344"),
};
const S55 = {
  "1K": PRO["1K"],
  "1.5K": sizes("1536x1536", "1728x1296", "1296x1728", "2048x1152", "1152x2048", "1872x1248", "1248x1872", "2352x1008"),
  "2K": PRO["2K"],
};
const STANDARD = {
  "2K": sizes("2048x2048", "2304x1728", "1728x2304", "2848x1600", "1600x2848", "2496x1664", "1664x2496", "3136x1344"),
  "4K": sizes("4096x4096", "4704x3520", "3520x4704", "5504x3040", "3040x5504", "4992x3328", "3328x4992", "6240x2656"),
};
const SEEDREAM = {
  "doubao-seedream-5-0-pro-260628": { title: "Doubao Seedream 5.0 Pro", sizes: PRO, references: 10 },
  "doubao-seedream-5-0-flash-260915": { title: "Doubao Seedream 5.0 Flash", sizes: PRO, references: 10 },
  "doubao-seedream-5-0-260128": { title: "Doubao Seedream 5.0", sizes: STANDARD, references: 14, single: true },
  "doubao-seedream-5-5-261028": { title: "Doubao Seedream 5.5", sizes: S55, references: 10, background: true },
};
const SEEDREAM_BACKGROUND_IDS = Object.entries(SEEDREAM).filter(([, model]) => model.background).map(([id]) => id);

const range = (first, last) => Array.from({ length: last - first + 1 }, (_, index) => first + index);
const VIDEO_RATIOS = ["adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"];
const V25 = { resolutions: ["480p", "720p", "1080p"], seconds: range(4, 30), references: 30, maxVideos: 10, maxAudios: 10, audioOnly: true, frameRatios: ["adaptive"] };
const V25_FLASH = { resolutions: ["480p", "720p"], seconds: range(4, 30), references: 10, maxVideos: 5, maxAudios: 5, audioOnly: true, frameRatios: ["adaptive"] };
const V20 = { resolutions: ["480p", "720p", "1080p", "4K"], seconds: range(4, 15), references: 9, maxVideos: 3, maxAudios: 3, audioOnly: false, frameRatios: VIDEO_RATIOS };
const SEEDANCE = {
  "doubao-seedance-2-5-260628": { title: "Doubao Seedance 2.5", service: "ark", ...V25 },
  "doubao-seedance-2-5-flash-261115": { title: "Doubao Seedance 2.5 Flash", service: "ark", ...V25_FLASH },
  "doubao-seedance-2-0-260128": { title: "Doubao Seedance 2.0", service: "ark", ...V20 },
  "dreamina-seedance-2-5-260628": { title: "Dreamina Seedance 2.5 (BytePlus)", service: "byteplus", ...V25 },
  "dreamina-seedance-2-5-flash-261115": { title: "Dreamina Seedance 2.5 Flash (BytePlus)", service: "byteplus", ...V25_FLASH },
  "dreamina-seedance-2-0-260128": { title: "Dreamina Seedance 2.0 (BytePlus)", service: "byteplus", ...V20 },
};
const SEED_AUDIO_15 = {
  "doubao-seed-audio-1-5-261128": { title: "Doubao Seed Audio 1.5", service: "ark" },
  "dola-seed-audio-1-5-261128": { title: "Dola Seed Audio 1.5 (BytePlus)", service: "byteplus" },
};

const wait = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason ?? new Error("Cancelled"));
    const onAbort = () => (clearTimeout(timer), reject(signal.reason ?? new Error("Cancelled")));
    const timer = setTimeout(() => (signal.removeEventListener("abort", onAbort), resolve()), ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
const detail = (value) => (typeof value === "string" && value.trim() ? value.trim() : value && typeof value === "object" ? detail(value.message) ?? detail(value.code) : undefined);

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

async function call(host, service, endpoint, init = {}) {
  const response = await host.fetch(service.api + endpoint, { timeoutMs: REQUEST_TIMEOUT_MS, ...init, headers: { authorization: `Bearer ${service.key}`, ...init.headers }, signal: host.signal });
  const parsed = await response.json().catch(() => null);
  const body = parsed && typeof parsed === "object" ? parsed : {};
  if (response.ok && !body.error) return body;
  const code = typeof body.error?.code === "string" ? body.error.code : undefined;
  const meta = { status: response.status, ...(code ? { code } : {}) };
  if (response.status === 401 || response.status === 403) {
    const safeCode = code && /^[a-zA-Z0-9._-]{1,64}$/.test(code) ? code : undefined;
    throw Object.assign(new Error(`${service.name} turned the API key down${safeCode ? ` (${safeCode})` : ""}. Check Volcengine in Settings → Providers.`), meta);
  }
  if (response.status === 429) throw Object.assign(new Error(`${service.name} is limiting requests; try again in a minute.`), meta);
  throw Object.assign(new Error(`${service.name}: ${detail(body.error) ?? detail(body.message) ?? `HTTP ${response.status}`}`), meta);
}

const MEDIA = {
  image: { label: "PNG, JPEG or WebP pictures", maxBytes: 30 * 1024 * 1024, mimes: [[/\.png$/i, "image/png"], [/\.jpe?g$/i, "image/jpeg"], [/\.webp$/i, "image/webp"]] },
  video: { label: "MP4, MOV or WebM videos", maxBytes: 50 * 1024 * 1024, mimes: [[/\.mp4$/i, "video/mp4"], [/\.mov$/i, "video/quicktime"], [/\.webm$/i, "video/webm"]] },
  audio: { label: "MP3, WAV, OGG or M4A audio", maxBytes: 20 * 1024 * 1024, mimes: [[/\.mp3$/i, "audio/mpeg"], [/\.wav$/i, "audio/wav"], [/\.ogg$/i, "audio/ogg"], [/\.m4a$/i, "audio/mp4"]] },
};

/** Validates and reads a project media file along with its digest for task receipt matching. */
async function readMedia(host, file, kind = "image") {
  const spec = MEDIA[kind];
  const type = spec.mimes.find(([pattern]) => pattern.test(file))?.[1];
  if (!type) throw new Error(`Volcengine takes ${spec.label}, not ${file}`);
  const bytes = await host.read(file);
  if (bytes.byteLength > spec.maxBytes) throw new Error(`${file} is over Volcengine's ${Math.round(spec.maxBytes / (1024 * 1024))} MB limit`);
  return { type, bytes, sha256: sha256(bytes) };
}

const toDataUri = ({ type, bytes }) => `data:${type};base64,${Buffer.from(bytes).toString("base64")}`;

/** A project media file as a data URI, enforcing format and size limits before base64 encoding. */
async function mediaDataUri(host, file, kind = "image") {
  return toDataUri(await readMedia(host, file, kind));
}

const choice = (models) => ({ anyOf: Object.entries(models).map(([id, model]) => ({ const: id, title: model.title })) });

// Doubao Speech: its own key, sent as X-Api-Key.
const SPEECH_API = "https://openspeech.bytedance.com/api/v3/";
const SPEECH_KEY = "{{secret:speechKey}}";
const DEFAULT_VOICE = "zh_female_vv_uranus_bigtts";
const DIALECTS = ["beijing", "dongbei", "henan", "shaanxi", "shanghai", "sichuan", "tianjin", "yue"];
const SPEECH_LANGUAGES = ["zh-cn", "en", "ja", "es-mx", "id", "pt-br", "pt", "ko", "it", "de", "fr", "th", "vi", "ru", "fil", "ms", "ar", "pl", "tr", "sv", "nl", "no", "uk", "fi", "da", "cs", "hu", "el", "ro", "hi", "es-es"];
const SEED_AUDIO_LANGUAGES = ["zh-cn", "en", "ja", "ko", "es-mx", "es-es", "de", "fr", "pt-br", "th", "vi", "ms", "fil", "it", "ru", "nl", "pl", "tr"];
// Seed Audio takes 3,000 characters; the app keeps 256 for the length, language and delivery it adds.
const SEED_AUDIO_PROMPT = 2744;

async function speech(host, endpoint, resource, body) {
  let response;
  try {
    response = await host.fetch(SPEECH_API + endpoint, {
      method: "POST",
      timeoutMs: REQUEST_TIMEOUT_MS,
      headers: { "content-type": "application/json", "x-api-key": SPEECH_KEY, "x-api-request-id": crypto.randomUUID(), ...(resource ? { "x-api-resource-id": resource } : {}) },
      body: JSON.stringify(body),
      signal: host.signal,
    });
  } catch (cause) {
    if (host.signal.aborted) throw cause;
    throw new Error(`Could not reach Doubao Speech (${cause instanceof Error ? cause.message : String(cause)})`);
  }
  if (response.ok) return response;
  if (response.status === 401 || response.status === 403) throw new Error("Doubao Speech turned the key down. Check Volcengine in Settings → Providers.");
  if (response.status === 429) throw new Error("Doubao Speech is limiting requests; try again in a minute.");
  const answer = await response.json().catch(() => ({}));
  failed({ code: answer.code ?? response.status, message: answer.message ?? `HTTP ${response.status}` }, endpoint === "tts/create" ? "Seed Audio" : "Speech synthesis 2.0");
  throw new Error(`Doubao Speech: HTTP ${response.status}`);
}

/** Doubao Speech says it went well with code 0, or 20000000 on the last line. */
function failed(event, service) {
  const code = Number(event?.code ?? 0);
  if (code === 0 || code === 20_000_000) return;
  const said = typeof event.message === "string" && event.message ? event.message : `code ${code}`;
  if (/quota exceeded|concurrency/i.test(said)) throw new Error(`Doubao Speech is limiting requests (${said}); try again in a minute.`);
  if (/permission denied|access denied|resource ID is mismatched|requested grant not found/i.test(said)) throw new Error(`This Doubao Speech key can't use ${service} (${said}); turn it on for the key's app in console.volcengine.com/speech.`);
  throw new Error(`Doubao Speech: ${said}`);
}

export default [
  {
    name: "image",
    summary: "Make a picture with Doubao Seedream on Volcengine Ark",
    description: "Seedream 5.5 makes 1K, 1.5K or 2K pictures (with optional transparent background) and takes up to 10 reference pictures; Seedream 5.0 Pro and Flash make 1K or 2K and take up to 10; Seedream 5.0 makes 2K or 4K and takes up to 14. Your Volcengine account pays per picture; see the Ark console's pricing.",
    risk: "paid",
    scope: "project",
    provides: "image",
    positional: ["prompt"],
    input: {
      type: "object",
      properties: {
        prompt: { type: "string", minLength: 1, description: "What to make" },
        model: { ...choice(SEEDREAM), default: "doubao-seedream-5-0-pro-260628" },
        aspectRatio: { enum: Object.keys(PRO["1K"]), default: "1:1" },
        resolution: { enum: ["1K", "1.5K", "2K", "4K"], description: "5.5: 1K, 1.5K or 2K; 5.0 Pro/Flash: 1K or 2K; 5.0: 2K or 4K. The smaller when not given" },
        background: { enum: ["auto", "opaque", "transparent"], description: "Seedream 5.5 only: transparent returns a PNG with alpha" },
        images: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 14, description: "Reference pictures in the project" },
      },
      required: ["prompt"],
      allOf: [
        ...Object.entries(SEEDREAM).map(([id, model]) => ({
          if: { properties: { model: { const: id } }, required: ["model"] },
          // oxlint-disable-next-line unicorn/no-thenable
          then: {
            properties: {
              resolution: { enum: Object.keys(model.sizes) },
              images: { maxItems: model.references },
            },
          },
        })),
        {
          if: { properties: { model: SEEDREAM_BACKGROUND_IDS.length === 1 ? { const: SEEDREAM_BACKGROUND_IDS[0] } : { enum: SEEDREAM_BACKGROUND_IDS } }, required: ["model"] },
          // oxlint-disable-next-line unicorn/no-thenable
          then: { properties: { background: { enum: ["auto", "opaque", "transparent"] } } },
          else: { not: { required: ["background"] } },
        },
      ],
    },
    async run(input, host) {
      const id = input.model ?? "doubao-seedream-5-0-pro-260628";
      const model = SEEDREAM[id];
      if (!model) throw new Error(`Seedream has no model ${id}; it has ${Object.keys(SEEDREAM).join(", ")}`);
      const resolutions = Object.keys(model.sizes);
      const resolution = input.resolution ?? resolutions[0];
      if (!model.sizes[resolution]) throw new Error(`${model.title} makes ${resolutions.join(" or ")}`);
      const size = model.sizes[resolution][input.aspectRatio ?? "1:1"];
      if (!size) throw new Error(`${model.title} takes ${Object.keys(model.sizes[resolution]).join(", ")}`);
      if (input.background !== undefined && !model.background) throw new Error(`${model.title} doesn't take background`);
      const images = input.images ?? [];
      if (images.length > model.references) throw new Error(`${model.title} takes up to ${model.references} reference pictures`);
      const service = SERVICES.ark;
      host.progress(`Sending to ${service.name}`);
      const body = await call(host, service, "/images/generations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: id,
          prompt: input.prompt,
          ...(images.length ? { image: await Promise.all(images.map((file) => mediaDataUri(host, file, "image"))) } : {}),
          size,
          output_format: "png",
          response_format: "b64_json",
          watermark: false,
          ...(model.background && input.background ? { background: input.background } : {}),
          ...(model.single ? { sequential_image_generation: "disabled" } : {}),
        }),
      });
      const result = body.data?.[0];
      if (result?.error) throw new Error(`${service.name}: ${detail(result.error) ?? "no picture"}`);
      let bytes;
      if (typeof result?.b64_json === "string" && result.b64_json) bytes = Buffer.from(result.b64_json.replace(/^data:[^,]*,/, ""), "base64");
      else if (typeof result?.url === "string" && result.url.startsWith("https://")) {
        const file = await host.fetch(result.url, { ...DOWNLOAD_FETCH, signal: host.signal });
        if (!file.ok) throw new Error(`Could not download ${service.name}'s picture (HTTP ${file.status})`);
        bytes = await file.arrayBuffer();
      } else throw new Error(`${service.name} made no picture`);
      await host.save(`seedream-${Date.now()}.${result.output_format === "jpeg" ? "jpg" : "png"}`, bytes);
      return { text: `Made it with ${model.title}:`, data: { model: id } };
    },
  },
  {
    name: "video",
    summary: "Make a video, with sound, with Seedance on Volcengine Ark or BytePlus",
    description:
      'From a prompt alone; from a first frame, and optionally a last (the first two pictures); or, with --options \'{"imagesAs":"reference"}\', from reference pictures it keeps the look of (Seedance 2.5 up to 30, 2.0 up to 9). With frames Seedance 2.5 takes their shape ("adaptive"). The Dreamina models run on BytePlus ModelArk with its key (byteplusKey). Your account pays per video; see the console\'s pricing.',
    risk: "paid",
    scope: "project",
    provides: "video",
    positional: ["prompt"],
    input: {
      type: "object",
      properties: {
        prompt: { type: "string", minLength: 1, description: "What happens, and how the camera moves" },
        model: { ...choice(SEEDANCE), default: "doubao-seedance-2-5-260628" },
        images: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 30, description: "The first frame, then optionally the last; or reference pictures with imagesAs reference" },
        videos: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 10, description: "Reference videos in the project (Seedance 2.5 up to 10, 2.0 up to 3)" },
        audios: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 10, description: "Reference audio clips in the project (Seedance 2.5 up to 10, 2.0 up to 3)" },
        imagesAs: { enum: ["frame", "reference"], default: "frame", description: "frame: the pictures are the first and last frames; reference: the video keeps their look" },
        seconds: { type: "integer", minimum: 4, maximum: 30, description: "4 to 30 (2.0: 4 to 15); 4 when not given" },
        resolution: { enum: ["480p", "720p", "1080p", "4K"], description: "4K only on 2.0; 480p when not given" },
        aspectRatio: { enum: VIDEO_RATIOS, description: "adaptive follows the frames" },
      },
      required: ["prompt"],
      allOf: Object.entries(SEEDANCE).map(([id, model]) => ({
        if: { properties: { model: { const: id } }, required: ["model"] },
        // oxlint-disable-next-line unicorn/no-thenable
        then: {
          properties: {
            images: { maxItems: model.references },
            videos: { maxItems: model.maxVideos },
            audios: { maxItems: model.maxAudios },
            seconds: { minimum: model.seconds[0], maximum: model.seconds.at(-1) },
            resolution: { enum: model.resolutions },
          },
        },
      })),
    },
    async run(input, host) {
      const id = input.model ?? "doubao-seedance-2-5-260628";
      const model = SEEDANCE[id];
      if (!model) throw new Error(`Seedance has no model ${id}; it has ${Object.keys(SEEDANCE).join(", ")}`);
      const service = SERVICES[model.service];
      const images = input.images ?? [];
      const videos = input.videos ?? [];
      const audios = input.audios ?? [];
      const hasMediaRef = videos.length > 0 || audios.length > 0;
      const asReference = (input.imagesAs ?? "frame") === "reference" || hasMediaRef;
      const seconds = input.seconds ?? model.seconds[0];
      if (!model.seconds.includes(seconds)) throw new Error(`${model.title} makes ${model.seconds[0]} to ${model.seconds.at(-1)} seconds`);
      const resolution = input.resolution ?? model.resolutions[0];
      if (!model.resolutions.includes(resolution)) throw new Error(`${model.title} makes ${model.resolutions.join(", ")}`);
      if (!asReference && images.length > 2) throw new Error("As frames, Seedance takes a first and a last picture; use imagesAs reference for more");
      if (images.length > model.references) throw new Error(`${model.title} takes up to ${model.references} reference pictures`);
      if (videos.length > model.maxVideos) throw new Error(`${model.title} takes up to ${model.maxVideos} reference videos`);
      if (audios.length > model.maxAudios) throw new Error(`${model.title} takes up to ${model.maxAudios} reference audio clips`);
      if (audios.length && !model.audioOnly && !images.length && !videos.length) throw new Error(`${model.title} requires at least one reference image or video when using reference audio`);
      const ratios = images.length && !asReference ? model.frameRatios : VIDEO_RATIOS;
      const ratio = input.aspectRatio ?? ratios[0];
      if (!ratios.includes(ratio)) throw new Error(`With frames, ${model.title} takes the frames' shape ("adaptive"), not ${ratio}`);
      const imageItems = await Promise.all(images.map((file) => readMedia(host, file, "image")));
      const videoItems = await Promise.all(videos.map((file) => readMedia(host, file, "video")));
      const audioItems = await Promise.all(audios.map((file) => readMedia(host, file, "audio")));
      const apiResolution = resolution === "4K" ? "4k" : resolution;
      const key = sha256(
        canonical({
          project: host.project ?? "",
          entry: "video",
          service: model.service,
          model: id,
          prompt: input.prompt,
          resolution: apiResolution,
          ratio,
          duration: seconds,
          media: [
            ...imageItems.map((item, index) => ({ kind: "image", type: item.type, role: asReference ? "reference_image" : index === 0 ? "first_frame" : "last_frame", sha256: item.sha256 })),
            ...videoItems.map((item) => ({ kind: "video", type: item.type, role: "reference_video", sha256: item.sha256 })),
            ...audioItems.map((item) => ({ kind: "audio", type: item.type, role: "reference_audio", sha256: item.sha256 })),
          ],
        }),
      );
      let saved = await loadReceipt(host, key, (entry) => typeof entry.id === "string" && entry.id.length > 0 && entry.service === model.service);
      for (;;) {
        const resumed = Boolean(saved);
        let taskId = saved?.id;
        saved = undefined;
        if (resumed) {
          host.progress("Resuming previous task...");
        } else {
          const content = [
            { type: "text", text: input.prompt },
            ...imageItems.map((item, index) => ({ type: "image_url", image_url: { url: toDataUri(item) }, role: asReference ? "reference_image" : index === 0 ? "first_frame" : "last_frame" })),
            ...videoItems.map((item) => ({ type: "video_url", video_url: { url: toDataUri(item) }, role: "reference_video" })),
            ...audioItems.map((item) => ({ type: "audio_url", audio_url: { url: toDataUri(item) }, role: "reference_audio" })),
          ];
          host.progress(`Sending to ${service.name}`);
          const created = await call(host, service, "/contents/generations/tasks", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: id, content, resolution: apiResolution, ratio, duration: seconds, generate_audio: true, watermark: false }),
          });
          if (typeof created.id !== "string" || !created.id) throw new Error(`${service.name} returned no task`);
          taskId = created.id;
          await saveReceipt(host, key, { id: taskId, service: model.service });
        }
        try {
          let url;
          for (;;) {
            let task;
            try {
              task = await call(host, service, `/contents/generations/tasks/${encodeURIComponent(taskId)}`, POLL_FETCH);
            } catch (cause) {
              if (cause.status === 404 || cause.status === 410 || /not.?found/i.test(String(cause.code ?? ""))) throw Object.assign(cause, { terminal: true });
              throw cause;
            }
            const state = String(task.status ?? "").toLowerCase();
            if (state === "succeeded") {
              url = task.content?.video_url;
              break;
            }
            if (["failed", "expired", "cancelled", "canceled"].includes(state))
              throw Object.assign(new Error(`${service.name}: ${detail(task.error) ?? `the video ${state}`}`), { terminal: true });
            host.progress(`${service.name} is making the video`);
            await wait(POLL_MS, host.signal);
          }
          if (typeof url !== "string" || !url.startsWith("https://")) throw Object.assign(new Error(`${service.name} finished without a video`), { terminal: true });
          host.progress("Downloading");
          const file = await host.fetch(url, { ...DOWNLOAD_FETCH, signal: host.signal });
          if (!file.ok) throw Object.assign(new Error(`Could not download ${service.name}'s video (HTTP ${file.status})`), { status: file.status });
          await host.save(`seedance-${Date.now()}.mp4`, await file.arrayBuffer());
          await clearReceipt(host, key);
          return { text: `Made it with ${model.title}:`, data: { model: id, task: taskId } };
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
    name: "speak",
    summary: "Read text aloud in a Doubao Speech voice, as an MP3 in the project",
    description:
      "Speech synthesis 2.0 on your Doubao Speech key, billed per character. Pick a voice from `omg volcengine voices`; one of your own cloned voices takes `cloned`. `style` says how to speak, e.g. whispering, excited.",
    risk: "paid",
    scope: "project",
    positional: ["text"],
    input: {
      type: "object",
      properties: {
        text: { type: "string", minLength: 1, maxLength: 10_000, description: "What to say" },
        voice: { type: "string", pattern: "^[A-Za-z0-9_-]+$", maxLength: 256, default: DEFAULT_VOICE, description: "A voice id from omg volcengine voices, or your cloned voice's speaker id" },
        cloned: { type: "boolean", default: false, description: "The voice is one you cloned" },
        language: { enum: SPEECH_LANGUAGES, description: "The language to read in, when the text could be read as another" },
        dialect: { enum: DIALECTS, description: "A Chinese dialect, for the voices that take one" },
        style: { type: "string", minLength: 1, maxLength: 200, description: "How to speak, e.g. whispering, excited" },
        speed: { type: "integer", minimum: -50, maximum: 100, description: "-50 is half speed, 100 double" },
        pitch: { type: "integer", minimum: -12, maximum: 12, description: "In semitones" },
        volume: { type: "integer", minimum: -50, maximum: 100 },
        format: { enum: ["mp3", "ogg_opus"], default: "mp3" },
      },
      required: ["text"],
    },
    async run(input, host) {
      const voice = input.voice ?? DEFAULT_VOICE;
      const preset = input.cloned ? undefined : VOICES.find((item) => item.id === voice);
      if (input.dialect && preset && !preset.dialects) throw new Error(`${preset.name} speaks no dialect; ${VOICES.filter((item) => item.dialects).map((item) => item.name).join(", ")} do`);
      if (input.style && (input.cloned || preset?.noInstructions)) throw new Error(`${preset?.name ?? "A cloned voice"} doesn't follow how-to-speak instructions`);
      const format = input.format ?? "mp3";
      const additions = {
        ...(input.language ? { explicit_language: input.language } : {}),
        ...(input.style ? { context_texts: [input.style] } : {}),
        ...(input.dialect ? { explicit_dialect: input.dialect } : {}),
        ...(input.pitch !== undefined ? { post_process: { pitch: input.pitch } } : {}),
      };
      host.progress("Speaking");
      const response = await speech(host, "tts/unidirectional", input.cloned ? "seed-icl-2.0" : "seed-tts-2.0", {
        req_params: {
          text: input.text.trim(),
          speaker: voice,
          ...(input.cloned ? { model: "seed-tts-2.0-standard" } : {}),
          audio_params: {
            format,
            sample_rate: format === "ogg_opus" ? 48000 : 24000,
            ...(input.volume !== undefined ? { loudness_rate: input.volume } : {}),
            ...(input.speed !== undefined ? { speech_rate: input.speed } : {}),
          },
          ...(Object.keys(additions).length ? { additions: JSON.stringify(additions) } : {}),
        },
      });
      // A line of JSON per chunk: the audio comes in pieces, then a last line says it's done.
      const chunks = [];
      for (const line of (await response.text()).split(/\r?\n/)) {
        if (!line.trim()) continue;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          throw new Error("Doubao Speech sent something that isn't speech");
        }
        failed(event, "Speech synthesis 2.0");
        if (typeof event.data === "string" && event.data) chunks.push(Buffer.from(event.data, "base64"));
      }
      if (!chunks.length) throw new Error("Doubao Speech returned no audio");
      await host.save(`speech-${Date.now()}.${format === "ogg_opus" ? "ogg" : "mp3"}`, Buffer.concat(chunks));
      return { text: `Spoken by ${preset?.name ?? voice}:`, data: { voice } };
    },
  },
  {
    name: "seed_audio",
    command: ["seed-audio"],
    summary: "Make sound effects, music or speech with Doubao Seed Audio 1.5 on Volcengine Ark or BytePlus",
    description:
      "Seed Audio 1.5 runs on your Volcengine Ark key (apiKey) — no separate Doubao Speech key needed. Dola Seed Audio 1.5 runs on BytePlus ModelArk (byteplusKey). Makes up to 6 minutes of speech, sound effects and music from one description.",
    risk: "paid",
    scope: "project",
    provides: "audio",
    positional: ["prompt"],
    input: {
      type: "object",
      properties: {
        prompt: { type: "string", minLength: 1, maxLength: 10_000, description: "What to make: speech, sound effects, music, or all together" },
        model: { ...choice(SEED_AUDIO_15), default: "doubao-seed-audio-1-5-261128" },
        seconds: { type: "number", exclusiveMinimum: 0, maximum: 360, description: "About how long (up to 360 seconds)" },
        format: { enum: ["wav", "mp3", "ogg_opus"], default: "wav" },
        sampleRate: { enum: [44100, 48000], description: "Sample rate in Hz (44100 or 48000; ogg_opus uses 48000)" },
      },
      required: ["prompt"],
    },
    async run(input, host) {
      const id = input.model ?? "doubao-seed-audio-1-5-261128";
      const model = SEED_AUDIO_15[id];
      if (!model) throw new Error(`Seed Audio 1.5 has no model ${id}; it has ${Object.keys(SEED_AUDIO_15).join(", ")}`);
      const format = input.format ?? "wav";
      if (format === "ogg_opus" && input.sampleRate === 44100) throw new Error("ogg_opus requires a 48000 Hz sample rate");
      const sampleRate = input.sampleRate ?? (format === "ogg_opus" ? 48000 : undefined);
      const prompt = [
        input.seconds !== undefined ? `Create audio approximately ${input.seconds} seconds long.` : "",
        input.prompt.trim(),
      ].filter(Boolean).join(" ");
      const service = SERVICES[model.service];
      host.progress(`Sending to ${service.name}`);
      const body = await call(host, service, "/contents/generations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: id,
          content: [{ type: "text", text: prompt }],
          output_format: format,
          ...(sampleRate ? { audio_config: { sample_rate: sampleRate } } : {}),
        }),
      });
      const result = body.content?.audios?.[0];
      let bytes;
      if (typeof result?.url === "string" && result.url.startsWith("https://")) {
        host.progress("Downloading");
        const file = await host.fetch(result.url, { ...DOWNLOAD_FETCH, signal: host.signal });
        if (!file.ok) throw new Error(`Could not download ${service.name}'s audio (HTTP ${file.status})`);
        bytes = await file.arrayBuffer();
      } else if (typeof result?.b64_json === "string" && result.b64_json) {
        bytes = Buffer.from(result.b64_json.replace(/^data:[^,]*,/, ""), "base64");
      } else {
        throw new Error(`${service.name} returned no audio`);
      }
      const ext = format === "ogg_opus" ? "ogg" : format;
      await host.save(`seed-audio-${Date.now()}.${ext}`, bytes);
      const durationMs = typeof result.duration_ms === "number" ? result.duration_ms : typeof body.usage?.duration_ms === "number" ? body.usage.duration_ms : undefined;
      return {
        text: `Made it with ${model.title}${durationMs !== undefined ? ` (${Math.round(durationMs / 100) / 10} s)` : ""}:`,
        data: { model: id },
      };
    },
  },
  {
    name: "audio",
    summary: "Make sound effects, music or speech from a description with Doubao Seed Audio",
    description:
      "Seed Audio 1.0 on your Doubao Speech key: one description makes voices, effects and music together, e.g. rain on a tin roof, or a knight shouting a battle cry over drums. Up to 120 seconds; loops aren't seamless. `voice` lends a voice from `omg volcengine voices` to the speech in it.",
    risk: "paid",
    scope: "project",
    provides: "audio",
    positional: ["prompt"],
    input: {
      type: "object",
      properties: {
        prompt: { type: "string", minLength: 1, maxLength: SEED_AUDIO_PROMPT, description: "What to make" },
        model: { anyOf: [{ const: "seed-audio-1.0", title: "Doubao Seed Audio 1.0" }], default: "seed-audio-1.0" },
        seconds: { type: "number", exclusiveMinimum: 0, maximum: 120, description: "About how long" },
        voice: { type: "string", pattern: "^[A-Za-z0-9_-]+$", maxLength: 256, description: "A voice id for the speech in it" },
        language: { enum: SEED_AUDIO_LANGUAGES, description: "The language of the speech in it" },
        style: { type: "string", minLength: 1, maxLength: 200, description: "How the speech in it is delivered" },
        speed: { type: "integer", minimum: -50, maximum: 100 },
        pitch: { type: "integer", minimum: -12, maximum: 12 },
        volume: { type: "integer", minimum: -50, maximum: 100 },
        format: { enum: ["mp3", "wav", "ogg_opus"], default: "mp3" },
      },
      required: ["prompt"],
    },
    async run(input, host) {
      const format = input.format ?? "mp3";
      // Seed Audio reads the length, language and delivery from the prompt itself, as the app writes them.
      const prompt = [
        input.seconds !== undefined ? `Create audio approximately ${input.seconds} seconds long.` : "",
        input.language ? `Language: ${input.language}.` : "",
        input.style ? `Delivery: ${input.style}.` : "",
        input.prompt.trim(),
      ].filter(Boolean).join(" ");
      host.progress("Making the sound");
      const response = await speech(host, "tts/create", undefined, {
        model: "seed-audio-1.0",
        text_prompt: prompt,
        ...(input.voice ? { references: [{ speaker: input.voice }] } : {}),
        audio_config: { format, sample_rate: 48000, pitch_rate: input.pitch ?? 0, speech_rate: input.speed ?? 0, loudness_rate: input.volume ?? 0 },
        watermark: { aigc_watermark: false, aigc_metadata: { enable: true } },
      });
      const body = await response.json().catch(() => ({}));
      failed(body, "Seed Audio");
      if (typeof body.audio !== "string" || !body.audio) throw new Error("Seed Audio returned no audio");
      await host.save(`seed-audio-${Date.now()}.${format === "ogg_opus" ? "ogg" : format}`, Buffer.from(body.audio, "base64"));
      return { text: `Made it with Seed Audio${typeof body.duration === "number" ? ` (${Math.round(body.duration * 10) / 10} s)` : ""}:`, data: { model: "seed-audio-1.0" } };
    },
  },
  {
    name: "voices",
    summary: "List the Doubao Speech voices to speak with",
    risk: "read",
    scope: "global",
    input: {
      type: "object",
      properties: {
        language: { type: "string", minLength: 2, description: "Only voices for this language, e.g. en or zh-cn" },
        search: { type: "string", minLength: 1, description: "Part of a voice's name or id" },
      },
    },
    async run(input) {
      const search = input.search?.toLowerCase();
      const voices = VOICES.filter((voice) => (!input.language || voice.language === input.language.toLowerCase()) && (!search || `${voice.id} ${voice.name}`.toLowerCase().includes(search)));
      const lines = voices.map((voice) => `${voice.id}  ${voice.name}  ${voice.gender}, ${voice.language}${voice.dialects ? ", dialects" : ""}`);
      return { text: lines.join("\n") || "No voices match", data: { voices } };
    },
  },
];
