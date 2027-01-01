// Meshy for OhMyGame Next, as the OhMyGame app runs it (meshy-provider.ts): a GLB from a prompt (text-to-3d) or from
// one to four pictures (image-to-3d, multi-image-to-3d), plus retexture, remesh, rigging/animation (with paid-rig reuse
// and multi-batch clip merging), animation library search, and account balance on Meshy API v2. A task is submitted,
// polled from /v2/tasks until it succeeds or fails, and its GLB downloaded. The engine puts the key in for
// api.meshy.ai; downloads go without it. Requests follow docs.meshy.ai.
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { mergeAnimationClips } from "./glb.mjs";

const API = "https://api.meshy.ai/openapi/v2";
const KEY = { authorization: "Bearer {{secret:apiKey}}" };
const POLL_MS = 2000;
const REQUEST_TIMEOUT_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const POLL_FETCH = { timeoutMs: REQUEST_TIMEOUT_MS, retries: 3 };
const DOWNLOAD_FETCH = { timeoutMs: DOWNLOAD_TIMEOUT_MS, retries: 3 };
const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const RECEIPTS_DIR = "pending-tasks";
const RIGS_DIR = "rigs";
const HEX_KEY = /^[0-9a-f]{64}$/;
/** Meshy rejects animation requests with more library actions than this; larger sets split across requests on the same rig. */
const ANIMATION_ACTIONS_PER_REQUEST = 10;
const MAX_ANIMATION_ACTIONS = 30;
const DEFAULT_HEIGHT_METERS = 1.7;
const RIG_EXPIRY_MARGIN_MS = 60 * 60_000;

// The app's presets: Meshy 6 and later take up to four pictures; T2.5 is the low-poly "smart topology" model.
// `latest` is Meshy's newest standard model (Meshy 7.5 since 2026-12).
const MODELS = {
  latest: { title: "Meshy Latest", pictures: 4, faces: [100, 300_000, 30_000] },
  "meshy-7.5": { title: "Meshy 7.5", pictures: 4, faces: [100, 300_000, 30_000] },
  "meshy-7.1": { title: "Meshy 7.1", pictures: 4, faces: [100, 300_000, 30_000] },
  "meshy-6": { title: "Meshy 6", pictures: 4, faces: [100, 300_000, 30_000] },
  "meshy-6-lite": { title: "Meshy 6 Lite", pictures: 4, faces: [100, 300_000, 30_000] },
  "meshy-t2.5": { title: "Meshy T2.5 (low poly)", pictures: 1, faces: [100, 30_000, 15_000], smart: true },
};
/** v2 has no default texture model; Meshy 7 is what painted textured models on v1. */
const TEXTURE_MODEL = "meshy-7";
const TEXTURE_MODELS = {
  "meshy-7": "Meshy 7",
  "meshy-n1": "Meshy N1",
  "meshy-6-lite": "Meshy 6 Lite",
};
/** Game-ready starter presets from Meshy's biped animation library. */
const MOVE_PRESETS = {
  idle: 0,
  walk: 30,
  run: 16,
  jump: 466,
  attack: 4,
  hit: 178,
  dead: 8,
};
const DEFAULT_MOVES = ["idle", "walk", "run", "jump", "attack", "hit", "dead"];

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

/** Reads a PNG or JPEG picture in the project along with its digest for task receipt matching. */
async function readPicture(host, file) {
  if (!/\.(png|jpe?g)$/i.test(file)) throw new Error(`Meshy takes PNG or JPEG pictures, not ${file}`);
  const bytes = await host.read(file);
  const type = /\.png$/i.test(file) ? "image/png" : "image/jpeg";
  return { type, bytes, sha256: sha256(bytes) };
}

const toDataUri = ({ type, bytes }) => `data:${type};base64,${Buffer.from(bytes).toString("base64")}`;

/** Reads either a project GLB (with content digest and lazy data URI) or a previous Meshy task ID. */
async function readSource(host, input) {
  const file = typeof input.file === "string" && input.file.trim() ? input.file.trim() : undefined;
  const taskId = typeof input.task === "string" && input.task.trim() ? input.task.trim() : undefined;
  if (file && taskId) throw new Error("Give either a GLB file or a Meshy task ID, not both");
  if (!file && !taskId) throw new Error("Give a GLB file in the project or a Meshy task ID");
  if (taskId) return { taskId };
  if (!/\.glb$/i.test(file)) throw new Error(`Meshy takes a .glb model, not ${file}`);
  const bytes = Buffer.from(await host.read(file));
  return { bytes, sha256: sha256(bytes), modelUrl: () => `data:application/octet-stream;base64,${bytes.toString("base64")}` };
}

async function call(host, url, init = {}) {
  let response;
  try {
    response = await host.fetch(url, { timeoutMs: REQUEST_TIMEOUT_MS, ...init, headers: { ...KEY, ...init.headers }, signal: host.signal });
  } catch (cause) {
    if (host.signal.aborted) throw cause;
    throw new Error(`Could not reach Meshy (${cause instanceof Error ? cause.message : String(cause)})`);
  }
  const parsed = await response.json().catch(() => null);
  const body = parsed && typeof parsed === "object" ? parsed : {};
  if (response.ok) return body;
  const message = typeof body.message === "string" ? body.message : "request failed";
  if (response.status === 401) throw Object.assign(new Error("Meshy turned the API key down. Check Meshy in Settings → Providers."), { status: 401 });
  // 403 is moderation, an IP allowlist or the plan; Meshy's message says which.
  if (response.status === 402 || response.status === 403) throw Object.assign(new Error(`Meshy: ${message}`), { status: response.status });
  if (response.status === 429) throw Object.assign(new Error("Meshy is limiting requests; try again in a minute."), { status: 429 });
  throw Object.assign(new Error(`Meshy HTTP ${response.status}: ${message}`), { status: response.status });
}

/** Polls an existing Meshy v2 task until it succeeds or terminates. */
async function pollTask(host, id, label) {
  for (;;) {
    let state;
    try {
      state = await call(host, `${API}/tasks/${encodeURIComponent(id)}`, POLL_FETCH);
    } catch (cause) {
      if (cause.status === 404 || cause.status === 410) throw Object.assign(cause, { terminal: true });
      throw cause;
    }
    if (typeof state.id === "string" && state.id !== id)
      throw Object.assign(new Error(`Meshy returned task ${state.id} instead of ${id}`), { terminal: true });
    const status = String(state.status ?? "").toUpperCase();
    if (status === "SUCCEEDED") return { id, state };
    if (["FAILED", "CANCELED", "CANCELLED", "EXPIRED"].includes(status))
      throw Object.assign(new Error(`Meshy: ${state.task_error?.message || `the task ${status.toLowerCase()}`}`), { terminal: true });
    host.progress(`${label}${typeof state.progress === "number" ? ` (${state.progress}%)` : ""}`);
    await wait(POLL_MS, host.signal);
  }
}

/**
 * Submits (or resumes via receipt key) a paid Meshy v2 task, polls until it succeeds, and runs `after(done)`.
 * Keeps the receipt on transient/save failures, clears it on terminal errors (retrying once fresh when resumed),
 * and clears it after `after` completes unless `keepReceipt` is true.
 */
async function runTrackedTask(host, { key, submit, label, sendMessage, after, keepReceipt = false }) {
  let saved = await loadReceipt(host, key, (entry) => typeof entry.id === "string" && entry.id.length > 0);
  for (;;) {
    const resumed = Boolean(saved);
    let taskId = saved?.id;
    saved = undefined;
    if (resumed) {
      host.progress("Resuming previous task...");
    } else {
      if (sendMessage) host.progress(sendMessage);
      const created = await submit();
      taskId = typeof created.id === "string" ? created.id : undefined;
      if (!taskId) throw new Error("Meshy returned no task");
      await saveReceipt(host, key, { id: taskId });
    }
    try {
      const done = await pollTask(host, taskId, label);
      const value = after ? await after(done) : done;
      if (!keepReceipt) await clearReceipt(host, key);
      return value;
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

async function downloadGlb(host, url) {
  if (typeof url !== "string" || !url.startsWith("https://")) throw Object.assign(new Error("Meshy finished without a GLB"), { terminal: true });
  host.progress("Downloading");
  const response = await host.fetch(url, { ...DOWNLOAD_FETCH, signal: host.signal });
  if (!response.ok) throw Object.assign(new Error(`Could not download Meshy's model (HTTP ${response.status})`), { status: response.status });
  return Buffer.from(await response.arrayBuffer());
}

/**
 * Status checks are free, so a cached rig is confirmed before animation credits are spent on it. Meshy can answer an
 * unknown task ID with another task of the account rather than 404, hence the strict ID check. Transient/rate-limit/
 * auth/network errors are rethrown so valid cached paid rigs are never deleted on temporary glitches.
 */
async function rigAvailable(host, rigTaskId) {
  try {
    const state = await call(host, `${API}/tasks/${encodeURIComponent(rigTaskId)}`, POLL_FETCH);
    if (state.id !== rigTaskId || String(state.status ?? "").toUpperCase() !== "SUCCEEDED") return false;
    if (typeof state.expires_at === "number" && state.expires_at <= Date.now() + RIG_EXPIRY_MARGIN_MS) return false;
    return true;
  } catch (cause) {
    if (cause?.status === 404 || cause?.status === 410) return false;
    throw cause;
  }
}

async function ensureRig(host, source, options) {
  const rigKey = createHash("sha256")
    .update(source.bytes ?? Buffer.from(`task:${source.taskId}`))
    .update(`\0${options.height}\0${options.rigType}\0${options.skeleton ?? ""}`)
    .digest("hex");
  const rigFile = storeFile(host, RIGS_DIR, rigKey);
  const cached = rigFile ? await readJson(rigFile) : undefined;
  if (cached && typeof cached.rigTaskId === "string" && cached.rigTaskId) {
    const expired = typeof cached.expiresAt === "number" && cached.expiresAt <= Date.now() + RIG_EXPIRY_MARGIN_MS;
    if (!expired && (await rigAvailable(host, cached.rigTaskId))) {
      return { rigTaskId: cached.rigTaskId, reused: true };
    }
    if (rigFile) await rm(rigFile, { force: true }).catch(() => {});
  } else if (cached && rigFile) {
    await rm(rigFile, { force: true }).catch(() => {});
  }
  const receiptKey = sha256(canonical({ project: host.project ?? "", entry: "rigging", rigKey }));
  const done = await runTrackedTask(host, {
    key: receiptKey,
    sendMessage: "Sending to Meshy for rigging",
    label: "Meshy is rigging the character",
    submit: () =>
      call(host, `${API}/rigging`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...(source.taskId ? { input_task_id: source.taskId } : { model_url: source.modelUrl() }),
          height_meters: options.height,
          ...(options.rigType !== "biped" ? { animation_type: options.rigType } : {}),
          ...(options.skeleton ? { skeleton_template: options.skeleton } : {}),
        }),
      }),
    after: async (rigDone) => {
      if (rigFile) {
        await writeJson(rigFile, {
          rigTaskId: rigDone.id,
          createdAt: new Date().toISOString(),
          ...(typeof rigDone.state.expires_at === "number" ? { expiresAt: rigDone.state.expires_at } : {}),
        }).catch(() => {});
      }
      return rigDone;
    },
  });
  return { rigTaskId: done.id, reused: false };
}

function resolveMoves(raw) {
  const list = raw?.length ? raw : DEFAULT_MOVES;
  if (list.length > MAX_ANIMATION_ACTIONS) throw new Error(`Choose 1 to ${MAX_ANIMATION_ACTIONS} animations`);
  return list.map((item) => {
    if (typeof item === "number" && Number.isInteger(item) && item >= 0) return item;
    const text = String(item ?? "").trim().toLowerCase();
    if (text in MOVE_PRESETS) return MOVE_PRESETS[text];
    if (/^\d+$/.test(text)) return Number(text);
    throw new Error(`Unknown Meshy animation "${item}"; pass a preset (${Object.keys(MOVE_PRESETS).join(", ")}) or a numeric action ID from omg meshy animations`);
  });
}

function chunks(values, size) {
  return Array.from({ length: Math.ceil(values.length / size) }, (_, index) => values.slice(index * size, (index + 1) * size));
}

export default [
  {
    name: "model",
    command: ["3d"],
    summary: "Make a 3D model (GLB) with Meshy, from a prompt or pictures",
    description:
      "From pictures of one object on a plain background (Meshy 6 and later take up to four views, T2.5 one), or from a prompt of up to 800 characters. Meshy T2.5 makes low-poly models. Your Meshy account pays in credits per model; see meshy.ai/pricing.",
    risk: "paid",
    scope: "project",
    provides: "3d",
    positional: ["prompt"],
    input: {
      type: "object",
      properties: {
        prompt: { type: "string", minLength: 1, maxLength: 800, description: "What to make, when no picture is given" },
        model: { anyOf: Object.entries(MODELS).map(([id, model]) => ({ const: id, title: model.title })), default: "latest" },
        images: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 4, description: "Pictures of the object in the project, PNG or JPEG" },
        faces: { type: "integer", minimum: 100, maximum: 300_000, description: "About how many triangles; 30,000 by default (T2.5: 15,000, at most 30,000)" },
        texture: { type: "boolean", default: true, description: "Paint it; without, a plain model, cheaper" },
        pbr: { type: "boolean", default: false, description: "Also metal, roughness and normal maps" },
      },
      allOf: Object.entries(MODELS).map(([id, model]) => ({
        if: { properties: { model: { const: id } }, required: ["model"] },
        // oxlint-disable-next-line unicorn/no-thenable
        then: {
          properties: {
            images: { maxItems: model.pictures },
            faces: { minimum: model.faces[0], maximum: model.faces[1], default: model.faces[2] },
          },
        },
      })),
    },
    async run(input, host) {
      const id = input.model ?? "latest";
      const model = MODELS[id];
      if (!model) throw new Error(`Meshy has no model ${id}; it has ${Object.keys(MODELS).join(", ")}`);
      const [min, max, fallback] = model.faces;
      const faces = input.faces ?? fallback;
      if (faces < min || faces > max) throw new Error(`${model.title} makes ${min.toLocaleString("en-US")} to ${max.toLocaleString("en-US")} faces`);
      const texture = input.texture ?? true;
      const pbr = texture && (input.pbr ?? false);
      const images = input.images ?? [];
      const common = {
        ai_model: id,
        should_texture: texture,
        ...(texture ? { texture_model: TEXTURE_MODEL, enable_pbr: pbr } : {}),
        target_polycount: faces,
        ...(model.smart ? {} : { should_remesh: true, topology: "triangle" }),
      };
      let pictures = [];
      let endpoint;
      if (images.length) {
        if (images.length > model.pictures) throw new Error(`${model.title} takes ${model.pictures === 1 ? "one picture" : `1 to ${model.pictures} pictures`}`);
        pictures = await Promise.all(images.map((file) => readPicture(host, file)));
        endpoint = pictures.length === 1 ? `${API}/image-to-3d` : `${API}/multi-image-to-3d`;
      } else {
        if (!input.prompt?.trim()) throw new Error("Give a prompt or a picture");
        endpoint = `${API}/text-to-3d`;
      }
      const key = sha256(
        canonical({
          project: host.project ?? "",
          entry: "model",
          endpoint,
          ...common,
          ...(pictures.length ? { images: pictures.map((pic) => ({ type: pic.type, sha256: pic.sha256 })) } : { prompt: input.prompt }),
        }),
      );
      return runTrackedTask(host, {
        key,
        sendMessage: "Sending to Meshy",
        label: "Meshy is making the model",
        submit: () => {
          const body = pictures.length
            ? pictures.length === 1
              ? { image_url: toDataUri(pictures[0]), ...common }
              : { image_urls: pictures.map(toDataUri), ...common }
            : { prompt: input.prompt, ...common };
          return call(host, endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        },
        after: async (done) => {
          const bytes = await downloadGlb(host, done.state.output?.model_urls?.glb);
          await host.save(`${id}-${Date.now()}.glb`, bytes);
          return { text: `Made it with ${model.title}:`, data: { model: id, task: done.id } };
        },
      });
    },
  },
  {
    name: "retexture",
    command: ["retexture"],
    summary: "Repaint an existing 3D model (GLB) with Meshy, from a prompt or style picture",
    description:
      "Takes a .glb file in the project (or a previous Meshy task ID) and generates new textures with Meshy API v2. Pass either a text prompt or a reference picture (not both), or neither for automatic texturing.",
    risk: "paid",
    scope: "project",
    tool: { media: ["3d"], title: { en: "Retexture (Meshy)", "zh-CN": "重绘贴图 (Meshy)" } },
    positional: ["file"],
    input: {
      type: "object",
      properties: {
        file: { type: "string", minLength: 1, description: "Source .glb model in the project" },
        task: { type: "string", minLength: 1, description: "Previous Meshy task ID instead of a local file" },
        prompt: { type: "string", minLength: 1, maxLength: 600, description: "Text prompt describing the desired texture style" },
        image: { type: "string", minLength: 1, description: "Reference style picture in the project, PNG or JPEG" },
        model: { anyOf: Object.entries(TEXTURE_MODELS).map(([id, title]) => ({ const: id, title })), default: TEXTURE_MODEL, description: "Meshy texture model" },
        pbr: { type: "boolean", default: false, description: "Also generate metallic, roughness and normal maps (not with Meshy N1)" },
        preserveUv: { type: "boolean", default: false, description: "Keep the model's existing UV layout instead of regenerating UVs" },
      },
    },
    async run(input, host) {
      const textureModel = input.model ?? TEXTURE_MODEL;
      if (!TEXTURE_MODELS[textureModel]) throw new Error(`Meshy has no texture model ${textureModel}; it has ${Object.keys(TEXTURE_MODELS).join(", ")}`);
      const pbr = input.pbr ?? false;
      if (pbr && textureModel === "meshy-n1") throw new Error("Meshy N1 paints base color only; turn PBR off or choose Meshy 7");
      const prompt = input.prompt?.trim();
      const image = input.image?.trim();
      if (prompt && image) throw new Error("Meshy retexture takes either a prompt or a reference picture, not both");
      const source = await readSource(host, input);
      const picture = image ? await readPicture(host, image) : undefined;
      const key = sha256(
        canonical({
          project: host.project ?? "",
          entry: "retexture",
          source: source.taskId ? { task: source.taskId } : { sha256: source.sha256 },
          texture_model: textureModel,
          enable_pbr: pbr,
          ...(prompt ? { texture_prompt: prompt } : {}),
          ...(picture ? { image: { type: picture.type, sha256: picture.sha256 } } : {}),
          ...(input.preserveUv ? { uv_mode: "preserve" } : {}),
        }),
      );
      return runTrackedTask(host, {
        key,
        sendMessage: "Sending to Meshy",
        label: "Meshy is retexturing the model",
        submit: () =>
          call(host, `${API}/retexture`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              ...(source.taskId ? { input_task_id: source.taskId } : { model_url: source.modelUrl() }),
              texture_model: textureModel,
              enable_pbr: pbr,
              ...(prompt ? { texture_prompt: prompt } : {}),
              ...(picture ? { texture_image_url: toDataUri(picture) } : {}),
              ...(input.preserveUv ? { uv_mode: "preserve" } : {}),
            }),
          }),
        after: async (done) => {
          const bytes = await downloadGlb(host, done.state.output?.model_urls?.glb);
          await host.save(`meshy-retexture-${Date.now()}.glb`, bytes);
          return { text: `Retextured it with ${TEXTURE_MODELS[textureModel]}:`, data: { model: textureModel, task: done.id } };
        },
      });
    },
  },
  {
    name: "remesh",
    command: ["remesh"],
    summary: "Decimate or rebuild a 3D model's mesh (GLB) with Meshy",
    description: "Rebuilds topology and polygon count for a .glb file in the project (or a previous Meshy task ID), from 100 to 300,000 faces as triangles or quads.",
    risk: "paid",
    scope: "project",
    tool: { media: ["3d"], title: { en: "Remesh (Meshy)", "zh-CN": "重构网格 (Meshy)" } },
    positional: ["file"],
    input: {
      type: "object",
      properties: {
        file: { type: "string", minLength: 1, description: "Source .glb model in the project" },
        task: { type: "string", minLength: 1, description: "Previous Meshy task ID instead of a local file" },
        faces: { type: "integer", minimum: 100, maximum: 300_000, default: 30_000, description: "Target polygon count (100–300,000)" },
        topology: { enum: ["triangle", "quad"], default: "triangle", description: "Output mesh topology" },
      },
    },
    async run(input, host) {
      const faces = input.faces ?? 30_000;
      if (!Number.isInteger(faces) || faces < 100 || faces > 300_000) throw new Error("Meshy remesh makes 100 to 300,000 faces");
      const topology = input.topology ?? "triangle";
      if (topology !== "triangle" && topology !== "quad") throw new Error(`Meshy remesh topology must be triangle or quad, not ${topology}`);
      const source = await readSource(host, input);
      const key = sha256(
        canonical({
          project: host.project ?? "",
          entry: "remesh",
          source: source.taskId ? { task: source.taskId } : { sha256: source.sha256 },
          target_polycount: faces,
          topology,
        }),
      );
      return runTrackedTask(host, {
        key,
        sendMessage: "Sending to Meshy",
        label: "Meshy is remeshing the model",
        submit: () =>
          call(host, `${API}/remesh`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              ...(source.taskId ? { input_task_id: source.taskId } : { model_url: source.modelUrl() }),
              target_polycount: faces,
              topology,
              target_formats: ["glb"],
            }),
          }),
        after: async (done) => {
          const bytes = await downloadGlb(host, done.state.output?.model_urls?.glb);
          await host.save(`meshy-remesh-${Date.now()}.glb`, bytes);
          return { text: `Remeshed it to ${faces.toLocaleString("en-US")} ${topology} faces with Meshy:`, data: { faces, topology, task: done.id } };
        },
      });
    },
  },
  {
    name: "animate",
    command: ["animate"],
    summary: "Rig a 3D character (GLB) and apply Meshy animation clips",
    description:
      "Rigs a character model (reusing its cached paid rig if previously rigged with the same settings) and bakes one or more library animations into a single multi-clip GLB. Pass preset names (idle, walk, run, jump, attack, hit, dead) or numeric IDs from omg meshy animations; sets over 10 moves batch automatically.",
    risk: "paid",
    scope: "project",
    tool: { media: ["3d"], title: { en: "Animate (Meshy)", "zh-CN": "添加动画 (Meshy)" } },
    positional: ["file"],
    input: {
      type: "object",
      properties: {
        file: { type: "string", minLength: 1, description: "Source .glb character model in the project" },
        task: { type: "string", minLength: 1, description: "Previous Meshy task ID instead of a local file" },
        moves: {
          type: "array",
          items: { type: "string", minLength: 1 },
          minItems: 1,
          maxItems: MAX_ANIMATION_ACTIONS,
          description: "Preset names (idle, walk, run, jump, attack, hit, dead) or numeric action IDs from omg meshy animations",
        },
        height: { type: "number", minimum: 0, maximum: 20, default: DEFAULT_HEIGHT_METERS, description: "Character height in meters (0 keeps original size)" },
        rigType: { enum: ["biped", "quadruped"], default: "biped", description: "Skeleton anatomy type" },
        skeleton: { type: "string", minLength: 1, description: "Optional biped skeleton template (e.g. mixamo, unity_humanoid, ue5_mannequin)" },
      },
    },
    async run(input, host) {
      const actionIds = resolveMoves(input.moves);
      const height = input.height ?? DEFAULT_HEIGHT_METERS;
      if (typeof height !== "number" || !Number.isFinite(height) || height < 0 || height > 20) throw new Error("Character height must be between 0 and 20 meters");
      const rigType = input.rigType ?? "biped";
      if (rigType !== "biped" && rigType !== "quadruped") throw new Error(`Meshy rigType must be biped or quadruped, not ${rigType}`);
      const skeleton = input.skeleton?.trim() || undefined;
      const source = await readSource(host, input);

      const { rigTaskId, reused } = await ensureRig(host, source, { height, rigType, skeleton });
      const batches = chunks(actionIds, ANIMATION_ACTIONS_PER_REQUEST);
      const glbs = [];
      const tasks = [];
      const batchKeys = [];
      for (const [index, batch] of batches.entries()) {
        const label = batches.length > 1 ? `Meshy is animating (${index + 1}/${batches.length})` : "Meshy is animating";
        const batchKey = sha256(canonical({ project: host.project ?? "", entry: "animate", rigTaskId, actionIds, batchIndex: index, batch }));
        const done = await runTrackedTask(host, {
          key: batchKey,
          sendMessage: label,
          label,
          keepReceipt: true,
          submit: () =>
            call(host, `${API}/animations`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ rig_task_id: rigTaskId, action_ids: batch }),
            }),
          after: async (animDone) => ({ id: animDone.id, bytes: await downloadGlb(host, animDone.state.output?.animation_glb_url) }),
        });
        batchKeys.push(batchKey);
        tasks.push(done.id);
        glbs.push(done.bytes);
      }
      const merged = glbs.length > 1 ? mergeAnimationClips(glbs) : glbs[0];
      await host.save(`meshy-animated-${Date.now()}.glb`, merged);
      await Promise.all(batchKeys.map((batchKey) => clearReceipt(host, batchKey)));
      return {
        text: `Animated it with Meshy (${actionIds.length} ${actionIds.length === 1 ? "clip" : "clips"}${reused ? ", reused rig" : ""}):`,
        data: { rigTask: rigTaskId, reusedRig: reused, tasks, actionIds },
      };
    },
  },
  {
    name: "animations",
    command: ["animations"],
    summary: "List Meshy's preset animation library (action IDs for omg meshy animate)",
    risk: "read",
    scope: "global",
    input: {
      type: "object",
      properties: {
        search: { type: "string", description: "Words in the animation's name or category" },
        rigType: { enum: ["biped", "quadruped"], description: "Filter by skeleton type" },
      },
    },
    async run(input, host) {
      const body = await call(host, `${API}/animations/library`, POLL_FETCH);
      const items = Array.isArray(body) ? body : [];
      const query = input.search?.trim().toLowerCase();
      const animations = items
        .flatMap((item) => {
          if (!item || typeof item !== "object") return [];
          const id = item.action_id;
          const name = typeof item.name === "string" ? item.name.trim() : "";
          if (typeof id !== "number" || !Number.isInteger(id) || !name) return [];
          const category = typeof item.category === "string" && item.category.trim() ? item.category.trim() : "Other";
          const subCategory = typeof item.sub_category === "string" && item.sub_category.trim() ? item.sub_category.trim() : "Other";
          const rigType = typeof item.rig_type === "string" ? item.rig_type : undefined;
          return [{ id, name, category, subCategory, ...(rigType ? { rigType } : {}) }];
        })
        .filter((item) => {
          if (input.rigType && item.rigType && item.rigType !== input.rigType) return false;
          if (query && !`${item.id} ${item.name} ${item.category} ${item.subCategory}`.toLowerCase().includes(query)) return false;
          return true;
        });
      const lines = animations.map((item) => `${item.id}  ${item.name}  ${item.category}/${item.subCategory}${item.rigType ? `  (${item.rigType})` : ""}`);
      return { text: lines.join("\n") || "No Meshy animations match", data: { animations } };
    },
  },
  {
    name: "balance",
    command: ["balance"],
    summary: "Check your Meshy account credit balance",
    risk: "read",
    scope: "global",
    input: { type: "object", properties: {} },
    async run(_input, host) {
      const body = await call(host, `${API}/balance`, POLL_FETCH);
      if (typeof body.balance !== "number") throw new Error("Meshy returned an invalid balance");
      const parts = [];
      if (typeof body.monthly_credits === "number") parts.push(`${body.monthly_credits} monthly`);
      if (typeof body.permanent_credits === "number") parts.push(`${body.permanent_credits} permanent`);
      const detail = parts.length ? ` (${parts.join(", ")})` : "";
      return {
        text: `Meshy balance: ${body.balance} credits${detail}`,
        data: {
          balance: body.balance,
          ...(typeof body.monthly_credits === "number" ? { monthlyCredits: body.monthly_credits } : {}),
          ...(typeof body.permanent_credits === "number" ? { permanentCredits: body.permanent_credits } : {}),
          ...(typeof body.monthly_resets_at === "number" ? { monthlyResetsAt: body.monthly_resets_at } : {}),
        },
      };
    },
  },
];
