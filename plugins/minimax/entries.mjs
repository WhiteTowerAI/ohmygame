// MiniMax (Hailuo) video for OhMyGame Next, as the OhMyGame app runs it (minimax-provider.ts, minimax-models.ts): H3
// and H3 Max, from a prompt, a first frame (and a last), or up to nine reference pictures. The international service
// (api.minimax.io) and the China one (api.minimax.cn) are separate accounts with separate keys, so each model comes
// twice. A video is a task: submit, poll until it succeeds or fails, download the MP4. The engine puts the key in for
// the API; the download goes without it.
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const POLL_MS = 5000;
const REQUEST_TIMEOUT_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const POLL_FETCH = { timeoutMs: REQUEST_TIMEOUT_MS, retries: 3 };
const DOWNLOAD_FETCH = { timeoutMs: DOWNLOAD_TIMEOUT_MS, retries: 3 };
const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const RECEIPTS_DIR = "pending-tasks";
const HEX_KEY = /^[0-9a-f]{64}$/;
const REGIONS = {
  global: { api: "https://api.minimax.io", key: "{{secret:apiKey}}", name: "MiniMax" },
  china: { api: "https://api.minimax.cn", key: "{{secret:chinaKey}}", name: "MiniMax China" },
};
const range = (first, last) => Array.from({ length: last - first + 1 }, (_, index) => first + index);
const SPECS = {
  "MiniMax-H3": { title: "MiniMax H3", resolutions: ["768p", "2K"], seconds: range(4, 15) },
  "MiniMax-H3-Max": { title: "MiniMax H3 Max", resolutions: ["480p", "768p"], seconds: range(5, 15) },
};
/** The model ids --model takes: each of MiniMax's, then each again with -cn for the China service. */
const MODELS = Object.fromEntries(
  Object.entries(SPECS).flatMap(([id, spec]) => [
    [id, { ...spec, id, region: "global" }],
    [`${id}-cn`, { ...spec, id, region: "china", title: `${spec.title} (China)` }],
  ]),
);
const RATIOS = ["adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"];
const MAX_REFERENCES = 9;
const MAX_VIDEOS = 3;
const MAX_AUDIOS = 3;
const MAX_TOTAL_FILES = 12;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;

const MEDIA = {
  image: { part: "image_url", label: "PNG, JPEG or WebP pictures", maxBytes: MAX_IMAGE_BYTES, mimes: [[/\.png$/i, "image/png"], [/\.jpe?g$/i, "image/jpeg"], [/\.webp$/i, "image/webp"]] },
  video: { part: "video_url", label: "MP4 or MOV videos", maxBytes: MAX_VIDEO_BYTES, mimes: [[/\.mp4$/i, "video/mp4"], [/\.mov$/i, "video/quicktime"]] },
  audio: { part: "audio_url", label: "MP3 or WAV audio", maxBytes: MAX_AUDIO_BYTES, mimes: [[/\.mp3$/i, "audio/mpeg"], [/\.wav$/i, "audio/wav"]] },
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

async function call(host, region, url, init = {}) {
  const response = await host.fetch(url, { timeoutMs: REQUEST_TIMEOUT_MS, ...init, headers: { authorization: `Bearer ${region.key}`, ...init.headers }, signal: host.signal });
  const parsed = await response.json().catch(() => null);
  const body = parsed && typeof parsed === "object" ? parsed : {};
  if (response.ok) return body;
  const meta = { status: response.status };
  if (response.status === 401 || response.status === 403)
    throw Object.assign(new Error(`${region.name} turned the API key down. Check MiniMax in Settings → Providers.`), meta);
  if (response.status === 429) throw Object.assign(new Error(`${region.name} is limiting requests; try again in a minute.`), meta);
  throw Object.assign(new Error(`${region.name}: ${detail(body.error) ?? detail(body.message) ?? `HTTP ${response.status}`}`), meta);
}

/** Validates and reads a reference file in the project along with its digest for task receipt matching. */
async function readMedia(host, file, kind, role) {
  const spec = MEDIA[kind];
  const type = spec.mimes.find(([pattern]) => pattern.test(file))?.[1];
  if (!type) throw new Error(`MiniMax takes ${spec.label}, not ${file}`);
  const bytes = await host.read(file);
  if (bytes.byteLength > spec.maxBytes) throw new Error(`${file} is over MiniMax's ${Math.round(spec.maxBytes / (1024 * 1024))} MB limit`);
  return { part: spec.part, type, role, bytes, sha256: sha256(bytes) };
}

const toMediaPart = ({ part, type, role, bytes }) => ({ type: part, [part]: { url: `data:${type};base64,${Buffer.from(bytes).toString("base64")}` }, role });

export default [
  {
    name: "video",
    summary: "Make a video with MiniMax (Hailuo H3)",
    description:
      'From a prompt alone; from a first frame, and optionally a last (the first two pictures); or, with --options \'{"imagesAs":"reference"}\', from up to nine pictures it keeps the look of. With frames the video takes their shape ("adaptive"). Models ending in -cn use the China service and its key (chinaKey). Your MiniMax account pays per video; see the pricing page of your MiniMax platform.',
    risk: "paid",
    scope: "project",
    provides: "video",
    positional: ["prompt"],
    input: {
      type: "object",
      properties: {
        prompt: { type: "string", minLength: 1, description: "What happens, and how the camera moves" },
        model: { anyOf: Object.entries(MODELS).map(([id, model]) => ({ const: id, title: model.title })), default: "MiniMax-H3" },
        images: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: MAX_REFERENCES, description: "The first frame, then optionally the last; or reference pictures with imagesAs reference" },
        videos: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: MAX_VIDEOS, description: "Reference videos in the project (up to 3, MP4 or MOV)" },
        audios: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: MAX_AUDIOS, description: "Reference audio clips in the project (up to 3, MP3 or WAV)" },
        imagesAs: { enum: ["frame", "reference"], default: "frame", description: "frame: the pictures are the first and last frames; reference: the video keeps their look" },
        seconds: { type: "integer", minimum: 4, maximum: 15, description: "4 to 15 (H3 Max: 5 to 15); the shortest when not given" },
        resolution: { enum: ["480p", "768p", "2K"], description: "H3: 768p or 2K; H3 Max: 480p or 768p" },
        aspectRatio: { enum: RATIOS, description: "adaptive follows the frames" },
      },
      required: ["prompt"],
      allOf: Object.entries(MODELS).map(([id, model]) => ({
        if: { properties: { model: { const: id } }, required: ["model"] },
        // oxlint-disable-next-line unicorn/no-thenable
        then: {
          properties: {
            seconds: { minimum: model.seconds[0], maximum: model.seconds.at(-1) },
            resolution: { enum: model.resolutions },
          },
        },
      })),
    },
    async run(input, host) {
      const name = input.model ?? "MiniMax-H3";
      const model = MODELS[name];
      if (!model) throw new Error(`MiniMax has no model ${name}; it has ${Object.keys(MODELS).join(", ")}`);
      const region = REGIONS[model.region];
      const images = input.images ?? [];
      const videos = input.videos ?? [];
      const audios = input.audios ?? [];
      const hasMediaRef = videos.length > 0 || audios.length > 0;
      const asReference = (input.imagesAs ?? "frame") === "reference" || hasMediaRef;
      const seconds = input.seconds ?? model.seconds[0];
      if (!model.seconds.includes(seconds)) throw new Error(`${model.title} makes ${model.seconds[0]} to ${model.seconds.at(-1)} seconds`);
      const resolution = input.resolution ?? model.resolutions[0];
      if (!model.resolutions.includes(resolution)) throw new Error(`${model.title} makes ${model.resolutions.join(" or ")}`);
      if (!asReference && images.length > 2) throw new Error("As frames, MiniMax takes a first and a last picture; use imagesAs reference for more");
      if (videos.length > MAX_VIDEOS) throw new Error(`${model.title} takes up to ${MAX_VIDEOS} reference videos`);
      if (audios.length > MAX_AUDIOS) throw new Error(`${model.title} takes up to ${MAX_AUDIOS} reference audio clips`);
      if (images.length + videos.length + audios.length > MAX_TOTAL_FILES) throw new Error(`${model.title} takes up to ${MAX_TOTAL_FILES} reference files in total`);
      if (audios.length && !images.length && !videos.length) throw new Error(`${model.title} requires at least one reference image or video when using reference audio`);
      // Frames decide the shape.
      const ratios = images.length && !asReference ? ["adaptive"] : RATIOS;
      const ratio = input.aspectRatio ?? ratios[0];
      if (!ratios.includes(ratio)) throw new Error(`With frames, MiniMax takes the frames' shape ("adaptive"), not ${ratio}`);
      const mediaItems = [
        ...(await Promise.all(images.map((file, index) => readMedia(host, file, "image", asReference ? "reference_image" : index === 0 ? "first_frame" : "last_frame")))),
        ...(await Promise.all(videos.map((file) => readMedia(host, file, "video", "reference_video")))),
        ...(await Promise.all(audios.map((file) => readMedia(host, file, "audio", "reference_audio")))),
      ];
      const apiResolution = resolution.toUpperCase();
      const key = sha256(
        canonical({
          project: host.project ?? "",
          entry: "video",
          region: model.region,
          model: model.id,
          prompt: input.prompt,
          resolution: apiResolution,
          ratio,
          duration: seconds,
          media: mediaItems.map((item) => ({ part: item.part, type: item.type, role: item.role, sha256: item.sha256 })),
        }),
      );
      let saved = await loadReceipt(host, key, (entry) => typeof entry.task === "string" && entry.task.length > 0 && entry.region === model.region);
      for (;;) {
        const resumed = Boolean(saved);
        let task = saved?.task;
        saved = undefined;
        if (resumed) {
          host.progress("Resuming previous task...");
        } else {
          const content = [{ type: "text", text: input.prompt }, ...mediaItems.map(toMediaPart)];
          host.progress(`Sending to ${region.name}`);
          const created = await call(host, region, `${region.api}/v2/video_generation`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: model.id, content, resolution: apiResolution, ratio, duration: seconds }),
          });
          task = created.task_id;
          if (typeof task !== "string" || !task) throw new Error(`${region.name} returned no task`);
          await saveReceipt(host, key, { task, region: model.region });
        }
        try {
          let url;
          for (;;) {
            let polled;
            try {
              polled = await call(host, region, `${region.api}/v2/query/video_generation/${encodeURIComponent(task)}`, POLL_FETCH);
            } catch (cause) {
              if (cause.status === 404 || cause.status === 410) throw Object.assign(cause, { terminal: true });
              throw cause;
            }
            const state = String(polled.task?.status ?? "").toLowerCase();
            if (state === "succeeded") {
              url = polled.task.content?.url;
              break;
            }
            if (["failed", "expired", "cancelled", "canceled"].includes(state))
              throw Object.assign(new Error(`${region.name}: ${detail(polled.task.error) ?? `the video ${state}`}`), { terminal: true });
            host.progress(`${region.name} is making the video`);
            await wait(POLL_MS, host.signal);
          }
          if (typeof url !== "string" || !url.startsWith("https://")) throw Object.assign(new Error(`${region.name} finished without a video`), { terminal: true });
          host.progress("Downloading");
          const file = await host.fetch(url, { ...DOWNLOAD_FETCH, signal: host.signal });
          if (!file.ok) throw Object.assign(new Error(`Could not download ${region.name}'s video (HTTP ${file.status})`), { status: file.status });
          await host.save(`${name.toLowerCase()}-${Date.now()}.mp4`, await file.arrayBuffer());
          await clearReceipt(host, key);
          return { text: `Made it with ${model.title}:`, data: { model: name, task } };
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
];
