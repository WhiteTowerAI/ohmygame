// Tripo for OhMyGame Next, as the OhMyGame app runs it (tripo-provider.ts): a GLB from a prompt, one picture or up to
// four views (front, left, back, right), plus retexture, mesh decimation, rigging/animation (with rig-check and
// paid-rig reuse), and account balance on Tripo API v3. Files are uploaded first for a file token; tasks are submitted
// and polled until they succeed or fail, and GLBs are downloaded without auth headers. Requests follow
// developers.tripo3d.ai.
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const API = "https://openapi.tripo3d.ai/v3/";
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
const VIEWS = ["front", "left", "back", "right"];
/** Tripo v3 retarget accepts at most 5 animations per request. */
const MAX_RETARGET_ANIMATIONS = 5;
/** Tripo retains task artifacts for 7 days; re-rig conservatively after 6 days. */
const RIG_MAX_AGE_MS = 6 * 24 * 60 * 60_000;

// The app's presets.
const MODELS = {
  "P1-20260311": { title: "Tripo P1", faces: [50, 20_000, 4_000] },
  "v3.1-20260211": { title: "Tripo V3.1", faces: [100, 1_500_000, 30_000] },
  "P2-20260801": { title: "Tripo P2 (preview)", faces: [48, 50_000, 4_000] },
  "v3.0-20250812": { title: "Tripo V3.0", faces: [100, 1_000_000, 30_000] },
  "v2.5-20250123": { title: "Tripo V2.5", faces: [100, 500_000, 30_000] },
};

const TEXTURE_MODELS = {
  "v3.5-20260815": "Tripo Texture V3.5",
  "v3.0-20250812": "Tripo Texture V3.0",
  "v2.5-20250123": "Tripo Texture V2.5",
};

const RIG_MODELS = {
  "v1.0-20240301": "Tripo Rig V1.0 (biped)",
  "v2.5-20260210": "Tripo Rig V2.5",
  "v3.0-20260909": "Tripo Rig V3.0",
};

const RIG_TYPES = ["biped", "quadruped", "hexapod", "octopod", "serpentine", "aquatic"];

/** Tripo has no animation-library endpoint; identifiers are scoped to the rig version and anatomy type. */
const TRIPO_ANIMATIONS_V1 = [
  "afraid", "agree", "angry_01", "angry_02", "angry_03", "basketball_shot", "bow", "box_01", "box_02", "box_03",
  "cast_a_spell", "cheer", "chop", "clap", "climb", "complain_01", "complain_02", "cross_body_crunch",
  "crossover_dribble", "cry", "dance_01", "dance_02", "dance_03", "dance_04", "dance_05", "dance_06", "defeat_02",
  "defeat_03", "depressed", "dig", "dive", "dribble", "fall", "fire", "flee_01", "flee_02", "flip", "fold_arms",
  "football_catch", "football_save", "football_pass", "freaky", "frightened", "front_kick_01", "front_kick_02",
  "frustrated_01", "frustrated_02", "golf", "greet_01", "greet_02", "greet_03", "greet_04", "heart_pose",
  "hit_to_body_01", "hit_to_body_02", "hit_to_head", "hit_to_side", "hit_to_stomach", "hug", "hurt", "idle",
  "jump_down", "jump", "jump_rope_01", "jump_rope_02", "laugh_01", "laugh_02", "lift_heavy", "look_around",
  "make_a_call_01", "make_a_call_02", "pitch_baseball", "play_mobile_game", "play_video_game", "press-up",
  "run_upstairs", "run", "scared_01", "scared_02", "scratch", "shoot", "shovel", "sing_01", "sing_02", "sing_03",
  "sing_04", "sit", "slash", "sob", "standing_relax", "surf", "swagger", "swim", "turn", "victory_celebration",
  "volleyball", "wait", "walk", "warm_up", "wave_goodbye_01", "wave_goodbye_02",
];
const TRIPO_BIPED_V2_V3 = ["idle", "walk", "run", "dive", "climb", "jump", "slash", "shoot", "hurt", "fall", "turn"];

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

/** Tripo answers { code: 0, data } when it went well. */
async function call(host, endpoint, init = {}) {
  let response;
  try {
    response = await host.fetch(API + endpoint, { timeoutMs: REQUEST_TIMEOUT_MS, ...init, headers: { ...KEY, ...init.headers }, signal: host.signal });
  } catch (cause) {
    if (host.signal.aborted) throw cause;
    throw new Error(`Could not reach Tripo (${cause instanceof Error ? cause.message : String(cause)})`);
  }
  const parsed = await response.json().catch(() => null);
  const body = parsed && typeof parsed === "object" ? parsed : {};
  if (response.ok && body.code === 0 && body.data && typeof body.data === "object") return body.data;
  const meta = { status: response.status, code: body.code };
  if (response.status === 401 || body.code === 1000 || body.code === 1001) throw Object.assign(new Error("Tripo turned the API key down. Check Tripo in Settings → Providers."), meta);
  if (response.status === 429 || body.code === 2000) throw Object.assign(new Error("Tripo is limiting requests; try again in a minute."), meta);
  if (body.code === 2010) throw Object.assign(new Error("Tripo says the account has no credits left."), meta);
  throw Object.assign(new Error(`Tripo: ${typeof body.message === "string" ? body.message : `HTTP ${response.status}`}`), meta);
}

async function uploadBytes(host, bytes, type, filename) {
  const form = new FormData();
  form.set("file", new Blob([bytes], { type }), filename);
  const uploaded = await call(host, "files", { method: "POST", body: form });
  if (typeof uploaded.file_token !== "string" || !uploaded.file_token) throw new Error("Tripo returned no upload token");
  return uploaded.file_token;
}

/** Validates and reads a picture in the project before checking receipts or uploading. */
async function readPicture(host, file) {
  const type = /\.png$/i.test(file) ? "image/png" : /\.jpe?g$/i.test(file) ? "image/jpeg" : undefined;
  if (!type) throw new Error(`Tripo takes PNG or JPEG pictures, not ${file}`);
  const bytes = await host.read(file);
  if (bytes.byteLength > 20 * 1024 * 1024) throw new Error(`${file} is over Tripo's 20 MB`);
  return { type, bytes, sha256: sha256(bytes) };
}

/** Uploads an already-read picture for the file token a Tripo task takes. */
const uploadPicture = (host, picture) => uploadBytes(host, picture.bytes, picture.type, picture.type === "image/png" ? "reference.png" : "reference.jpg");

/** Reads either a local project GLB (with digest) or a previous Tripo task ID. */
async function readSource(host, input) {
  const file = typeof input.file === "string" && input.file.trim() ? input.file.trim() : undefined;
  const taskId = typeof input.task === "string" && input.task.trim() ? input.task.trim() : undefined;
  if (file && taskId) throw new Error("Give either a GLB file or a Tripo task ID, not both");
  if (!file && !taskId) throw new Error("Give a GLB file in the project or a Tripo task ID");
  if (taskId) return { taskId };
  if (!/\.glb$/i.test(file)) throw new Error(`Tripo takes a .glb model, not ${file}`);
  const bytes = Buffer.from(await host.read(file));
  return { bytes, sha256: sha256(bytes) };
}

/** Polls an existing Tripo v3 task until it succeeds or terminates. */
async function pollTask(host, id, label) {
  for (;;) {
    let state;
    try {
      state = await call(host, `tasks/${encodeURIComponent(id)}`, POLL_FETCH);
    } catch (cause) {
      if (cause.status === 404 || cause.status === 410 || cause.code === 2001) throw Object.assign(cause, { terminal: true });
      throw cause;
    }
    if (typeof state.task_id === "string" && state.task_id !== id)
      throw Object.assign(new Error(`Tripo returned task ${state.task_id} instead of ${id}`), { terminal: true });
    if (state.status === "success") return { id, state };
    if (["failed", "cancelled", "canceled", "banned", "expired"].includes(String(state.status)))
      throw Object.assign(new Error(`Tripo: ${state.error_message || `the task ${state.status}`}`), { terminal: true });
    if (!["queued", "running"].includes(String(state.status))) throw Object.assign(new Error(`Tripo says ${state.status}`), { terminal: true });
    host.progress(`Tripo is ${state.status === "queued" ? "queued" : label}${typeof state.progress === "number" ? ` (${state.progress}%)` : ""}`);
    await wait(POLL_MS, host.signal);
  }
}

/**
 * Submits (or resumes via receipt key) a paid Tripo v3 task, polls /tasks/{id} until it succeeds, and runs `after(done)`.
 * Keeps the receipt on transient/save failures, clears it on terminal errors (retrying once fresh when resumed),
 * and clears it after `after` completes.
 */
async function runTrackedTask(host, { key, submit, label, after }) {
  let saved = await loadReceipt(host, key, (entry) => typeof entry.task === "string" && entry.task.length > 0);
  for (;;) {
    const resumed = Boolean(saved);
    let taskId = saved?.task;
    saved = undefined;
    if (resumed) {
      host.progress("Resuming previous task...");
    } else {
      const submitted = await submit();
      taskId = submitted.task_id;
      if (typeof taskId !== "string" || !taskId) throw new Error("Tripo returned no task");
      await saveReceipt(host, key, { task: taskId });
    }
    try {
      const done = await pollTask(host, taskId, label);
      const value = after ? await after(done) : done;
      await clearReceipt(host, key);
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

async function downloadGlb(host, state) {
  const url = state.output?.model_url;
  if (typeof url !== "string" || !url.startsWith("https://")) throw Object.assign(new Error("Tripo finished without a GLB"), { terminal: true });
  host.progress("Downloading");
  const file = await host.fetch(url, { ...DOWNLOAD_FETCH, signal: host.signal });
  if (!file.ok) throw Object.assign(new Error(`Could not download Tripo's model (HTTP ${file.status})`), { status: file.status });
  return Buffer.from(await file.arrayBuffer());
}

/** Confirms a cached rig task is still available; rethrows transient/rate-limit/auth/network errors to preserve cached rigs. */
async function rigAvailable(host, rigTaskId) {
  try {
    const state = await call(host, `tasks/${encodeURIComponent(rigTaskId)}`, POLL_FETCH);
    if (typeof state.task_id === "string" && state.task_id !== rigTaskId) return false;
    return state.status === "success";
  } catch (cause) {
    if (cause?.status === 404 || cause?.status === 410 || cause?.code === 2001) return false;
    throw cause;
  }
}

function resolveTripoMoves(raw, rigModel, rigType) {
  if (!RIG_MODELS[rigModel]) throw new Error(`Tripo has no rig model ${rigModel}; it has ${Object.keys(RIG_MODELS).join(", ")}`);
  if (!RIG_TYPES.includes(rigType)) throw new Error(`Tripo has no rig type ${rigType}; it has ${RIG_TYPES.join(", ")}`);
  if (rigModel === "v1.0-20240301" && rigType !== "biped") throw new Error("Tripo Rig V1.0 only supports biped characters; choose v2.5-20260210 or v3.0-20260909 for creatures");
  const names =
    rigModel === "v1.0-20240301"
      ? TRIPO_ANIMATIONS_V1
      : rigType === "biped"
        ? TRIPO_BIPED_V2_V3
        : [rigType === "serpentine" || rigType === "aquatic" ? "march" : "walk"];
  const prefix = rigModel === "v1.0-20240301" ? "biped:" : rigType === "biped" ? "" : `${rigType}:`;
  const byName = new Map(names.map((name) => [name, `preset:${prefix}${name}`]));
  const byFull = new Set(byName.values());
  const requested = raw?.length ? raw : rigType === "biped" ? ["idle", "walk", "run", "jump"] : names.slice(0, 1);
  if (requested.length > MAX_RETARGET_ANIMATIONS) throw new Error(`Tripo animates at most ${MAX_RETARGET_ANIMATIONS} moves per request`);
  return requested.map((item) => {
    const value = String(item ?? "").trim();
    if (byFull.has(value)) return value;
    const mapped = byName.get(value.toLowerCase());
    if (mapped) return mapped;
    throw new Error(`Animation "${item}" is not available for Tripo ${rigModel} (${rigType}); examples: ${names.slice(0, 6).join(", ")}`);
  });
}

async function ensureRig(host, source, { rigModel, rigType }) {
  const rigKey = createHash("sha256")
    .update(source.bytes ?? Buffer.from(`task:${source.taskId}`))
    .update(`\0${rigModel}\0${rigType}`)
    .digest("hex");
  const rigFile = storeFile(host, RIGS_DIR, rigKey);
  const cached = rigFile ? await readJson(rigFile) : undefined;
  if (cached && typeof cached.rigTaskId === "string" && cached.rigTaskId) {
    const age = Date.now() - Date.parse(cached.createdAt ?? "");
    if (Number.isFinite(age) && age < RIG_MAX_AGE_MS && (await rigAvailable(host, cached.rigTaskId))) {
      return { rigTaskId: cached.rigTaskId, reused: true };
    }
    if (rigFile) await rm(rigFile, { force: true }).catch(() => {});
  } else if (cached && rigFile) {
    await rm(rigFile, { force: true }).catch(() => {});
  }
  const receiptKey = sha256(canonical({ project: host.project ?? "", entry: "rigging", rigKey }));
  const rig = await runTrackedTask(host, {
    key: receiptKey,
    label: "rigging the character",
    submit: async () => {
      const inputRef = source.taskId ?? (host.progress("Uploading the model to Tripo"), await uploadBytes(host, source.bytes, "model/gltf-binary", "model.glb"));
      host.progress("Checking rig compatibility");
      const checkSubmitted = await call(host, "animations/rig-check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: inputRef }),
      });
      if (typeof checkSubmitted.task_id !== "string" || !checkSubmitted.task_id) throw new Error("Tripo returned no task");
      const check = await pollTask(host, checkSubmitted.task_id, "checking rig compatibility");
      const checkOut = check.state.output ?? {};
      if (checkOut.riggable !== true || checkOut.rig_type !== rigType) {
        throw new Error(`Tripo rig check requires ${String(checkOut.rig_type ?? "a riggable model")}; choose the matching rigType`);
      }
      host.progress("Sending to Tripo for rigging");
      return call(host, "animations/rig", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: inputRef, model: rigModel, rig_type: rigType, spec: "tripo", out_format: "glb" }),
      });
    },
    after: async (done) => {
      if (rigFile) await writeJson(rigFile, { rigTaskId: done.id, createdAt: new Date().toISOString() }).catch(() => {});
      return done;
    },
  });
  return { rigTaskId: rig.id, reused: false };
}

export default [
  {
    name: "model",
    command: ["3d"],
    summary: "Make a 3D model (GLB) with Tripo, from a prompt or pictures",
    description:
      "From a picture of one object on a plain background, or up to four views of it in the order front, left, back, right; or from a prompt of up to 1,024 characters. Tripo P1 makes light models for games (4,000 faces by default). Your Tripo account pays in credits per model; see platform.tripo3d.ai.",
    risk: "paid",
    scope: "project",
    provides: "3d",
    positional: ["prompt"],
    input: {
      type: "object",
      properties: {
        prompt: { type: "string", minLength: 1, maxLength: 1024, description: "What to make, when no picture is given" },
        model: { anyOf: Object.entries(MODELS).map(([id, model]) => ({ const: id, title: model.title })), default: "P1-20260311" },
        images: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 4, description: "A picture of the object, or views in the order front, left, back, right; PNG or JPEG in the project" },
        faces: { type: "integer", minimum: 48, maximum: 1_500_000, description: "At most this many faces; the model's default when not given" },
        texture: { type: "boolean", default: true, description: "Paint it" },
        pbr: { type: "boolean", default: false, description: "Also metal, roughness and normal maps" },
      },
      allOf: Object.entries(MODELS).map(([id, model]) => ({
        if: { properties: { model: { const: id } }, required: ["model"] },
        // oxlint-disable-next-line unicorn/no-thenable
        then: {
          properties: {
            faces: { minimum: model.faces[0], maximum: model.faces[1], default: model.faces[2] },
          },
        },
      })),
    },
    async run(input, host) {
      const id = input.model ?? "P1-20260311";
      const model = MODELS[id];
      if (!model) throw new Error(`Tripo has no model ${id}; it has ${Object.keys(MODELS).join(", ")}`);
      const [min, max, fallback] = model.faces;
      const faces = input.faces ?? fallback;
      if (faces < min || faces > max) throw new Error(`${model.title} makes ${min.toLocaleString("en-US")} to ${max.toLocaleString("en-US")} faces`);
      const texture = input.texture ?? true;
      const pbr = texture && (input.pbr ?? false);
      const images = input.images ?? [];
      if (!images.length && !input.prompt?.trim()) throw new Error("Give a prompt or a picture");
      const pictures = [];
      for (const file of images) pictures.push(await readPicture(host, file));
      const key = sha256(
        canonical({
          project: host.project ?? "",
          entry: "model",
          model: id,
          faces,
          texture,
          pbr,
          ...(pictures.length ? { images: pictures.map((pic) => ({ type: pic.type, sha256: pic.sha256 })) } : { prompt: input.prompt }),
        }),
      );
      return runTrackedTask(host, {
        key,
        label: "making the model",
        submit: async () => {
          host.progress(pictures.length ? "Uploading the pictures to Tripo" : "Sending to Tripo");
          const tokens = [];
          for (const picture of pictures) tokens.push(await uploadPicture(host, picture));
          const kind = !tokens.length ? "text-to-model" : tokens.length === 1 ? "image-to-model" : "multiview-to-model";
          const body = {
            model: id,
            face_limit: faces,
            texture,
            pbr,
            ...(!tokens.length ? { prompt: input.prompt } : tokens.length === 1 ? { input: tokens[0] } : { inputs: tokens.map((token, index) => ({ [VIEWS[index]]: token })) }),
          };
          return call(host, `generation/${kind}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        },
        after: async (done) => {
          const bytes = await downloadGlb(host, done.state);
          await host.save(`tripo-${id}-${Date.now()}.glb`, bytes);
          return { text: `Made it with ${model.title}:`, data: { model: id, task: done.id } };
        },
      });
    },
  },
  {
    name: "retexture",
    command: ["retexture"],
    summary: "Repaint an existing 3D model (GLB) with Tripo, from a prompt or reference picture",
    description:
      "Takes a .glb file in the project (or a previous Tripo task ID) and generates new textures with Tripo v3. Pass either a text prompt or a reference picture (not both), or omit both for automatic texturing.",
    risk: "paid",
    scope: "project",
    tool: { media: ["3d"], title: { en: "Retexture (Tripo)", "zh-CN": "重绘贴图 (Tripo)" } },
    positional: ["file"],
    input: {
      type: "object",
      properties: {
        file: { type: "string", minLength: 1, description: "Source .glb model in the project" },
        task: { type: "string", minLength: 1, description: "Previous Tripo task ID instead of a local file" },
        prompt: { type: "string", minLength: 1, maxLength: 1024, description: "Text prompt describing the desired texture" },
        image: { type: "string", minLength: 1, description: "Reference picture in the project, PNG or JPEG" },
        model: { anyOf: Object.entries(TEXTURE_MODELS).map(([id, title]) => ({ const: id, title })), default: "v3.5-20260815", description: "Tripo texture model version" },
        quality: { enum: ["standard", "detailed", "fast"], default: "standard", description: "Texture quality (fast requires v3.5-20260815)" },
        pbr: { type: "boolean", default: false, description: "Also generate PBR maps" },
      },
    },
    async run(input, host) {
      const model = input.model ?? "v3.5-20260815";
      if (!TEXTURE_MODELS[model]) throw new Error(`Tripo has no texture model ${model}; it has ${Object.keys(TEXTURE_MODELS).join(", ")}`);
      const quality = input.quality ?? "standard";
      if (quality === "fast" && model !== "v3.5-20260815") throw new Error("Fast textures require Tripo Texture V3.5 (v3.5-20260815)");
      const prompt = input.prompt?.trim();
      const image = input.image?.trim();
      if (prompt && image) throw new Error("Tripo retexture takes either a prompt or a reference picture, not both");
      const source = await readSource(host, input);
      const picture = image ? await readPicture(host, image) : undefined;
      const pbr = input.pbr ?? false;
      const key = sha256(
        canonical({
          project: host.project ?? "",
          entry: "retexture",
          source: source.taskId ? { task: source.taskId } : { sha256: source.sha256 },
          model,
          pbr,
          quality,
          ...(picture ? { image: { type: picture.type, sha256: picture.sha256 } } : prompt ? { prompt } : {}),
        }),
      );
      return runTrackedTask(host, {
        key,
        label: "retexturing the model",
        submit: async () => {
          const imageToken = picture ? (host.progress("Uploading the picture to Tripo"), await uploadPicture(host, picture)) : undefined;
          const inputRef = source.taskId ?? (host.progress("Uploading the model to Tripo"), await uploadBytes(host, source.bytes, "model/gltf-binary", "model.glb"));
          const body = {
            input: inputRef,
            model,
            pbr,
            texture_quality: quality,
            ...(imageToken ? { texture_prompt: { image: imageToken } } : prompt ? { texture_prompt: { text: prompt } } : {}),
          };
          host.progress("Sending to Tripo");
          return call(host, "models/texture", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        },
        after: async (done) => {
          const bytes = await downloadGlb(host, done.state);
          await host.save(`tripo-retexture-${Date.now()}.glb`, bytes);
          return { text: `Retextured it with ${TEXTURE_MODELS[model]}:`, data: { model, task: done.id } };
        },
      });
    },
  },
  {
    name: "remesh",
    command: ["remesh"],
    summary: "Decimate or retopologize a 3D model (GLB) with Tripo",
    description: "Reduces or rebuilds polygon count for a .glb file in the project (or a previous Tripo task ID), from 500 to 20,000 faces as triangles or quads.",
    risk: "paid",
    scope: "project",
    tool: { media: ["3d"], title: { en: "Remesh (Tripo)", "zh-CN": "重构网格 (Tripo)" } },
    positional: ["file"],
    input: {
      type: "object",
      properties: {
        file: { type: "string", minLength: 1, description: "Source .glb model in the project" },
        task: { type: "string", minLength: 1, description: "Previous Tripo task ID instead of a local file" },
        faces: { type: "integer", minimum: 500, maximum: 20_000, default: 4_000, description: "Target face limit (500–20,000)" },
        quad: { type: "boolean", default: false, description: "Produce quad topology instead of triangles" },
        bake: { type: "boolean", default: true, description: "Bake textures onto the decimated mesh" },
        model: { enum: ["v3.0", "v2.0", "v1.0"], default: "v3.0", description: "Tripo decimation version" },
      },
    },
    async run(input, host) {
      const faces = input.faces ?? 4_000;
      if (!Number.isInteger(faces) || faces < 500 || faces > 20_000) throw new Error("Tripo remesh makes 500 to 20,000 faces");
      const model = input.model ?? "v3.0";
      const quad = input.quad ?? false;
      const bake = input.bake ?? true;
      const source = await readSource(host, input);
      const key = sha256(
        canonical({
          project: host.project ?? "",
          entry: "remesh",
          source: source.taskId ? { task: source.taskId } : { sha256: source.sha256 },
          model,
          faces,
          quad,
          bake,
        }),
      );
      return runTrackedTask(host, {
        key,
        label: "remeshing the model",
        submit: async () => {
          const inputRef = source.taskId ?? (host.progress("Uploading the model to Tripo"), await uploadBytes(host, source.bytes, "model/gltf-binary", "model.glb"));
          host.progress("Sending to Tripo");
          return call(host, "mesh/decimate", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ input: inputRef, model, face_limit: faces, quad, bake }),
          });
        },
        after: async (done) => {
          const bytes = await downloadGlb(host, done.state);
          await host.save(`tripo-remesh-${Date.now()}.glb`, bytes);
          return { text: `Remeshed it to ${faces.toLocaleString("en-US")} ${quad ? "quad" : "triangle"} faces with Tripo:`, data: { faces, quad, task: done.id } };
        },
      });
    },
  },
  {
    name: "animate",
    command: ["animate"],
    summary: "Check, rig and animate a 3D character (GLB) with Tripo",
    description:
      "Runs Tripo rig-check, rigs the model (reusing its cached paid rig if previously rigged with the same settings), and retargets up to 5 animation presets into an animated GLB.",
    risk: "paid",
    scope: "project",
    tool: { media: ["3d"], title: { en: "Animate (Tripo)", "zh-CN": "添加动画 (Tripo)" } },
    positional: ["file"],
    input: {
      type: "object",
      properties: {
        file: { type: "string", minLength: 1, description: "Source .glb character model in the project" },
        task: { type: "string", minLength: 1, description: "Previous Tripo task ID instead of a local file" },
        moves: {
          type: "array",
          items: { type: "string", minLength: 1 },
          minItems: 1,
          maxItems: MAX_RETARGET_ANIMATIONS,
          description: "Up to 5 animation preset names (e.g. idle, walk, run, jump) or full Tripo preset IDs",
        },
        rigModel: { anyOf: Object.entries(RIG_MODELS).map(([id, title]) => ({ const: id, title })), default: "v1.0-20240301", description: "Tripo rigging model version" },
        rigType: { enum: RIG_TYPES, default: "biped", description: "Skeleton anatomy type" },
        inPlace: { type: "boolean", default: false, description: "Keep the character centered in place (strip root motion)" },
      },
    },
    async run(input, host) {
      const rigModel = input.rigModel ?? "v1.0-20240301";
      const rigType = input.rigType ?? "biped";
      const animations = resolveTripoMoves(input.moves, rigModel, rigType);
      const source = await readSource(host, input);
      const { rigTaskId, reused } = await ensureRig(host, source, { rigModel, rigType });
      const inPlace = input.inPlace ?? false;
      const key = sha256(canonical({ project: host.project ?? "", entry: "animate", rigTaskId, animations, inPlace }));
      return runTrackedTask(host, {
        key,
        label: "animating the character",
        submit: () => {
          host.progress("Retargeting animations");
          return call(host, "animations/retarget", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              input: rigTaskId,
              animations,
              out_format: "glb",
              bake_animation: true,
              export_with_geometry: true,
              animate_in_place: inPlace,
            }),
          });
        },
        after: async (done) => {
          const bytes = await downloadGlb(host, done.state);
          await host.save(`tripo-animated-${Date.now()}.glb`, bytes);
          return {
            text: `Animated it with Tripo (${animations.length} ${animations.length === 1 ? "clip" : "clips"}${reused ? ", reused rig" : ""}):`,
            data: { rigTask: rigTaskId, reusedRig: reused, task: done.id, animations },
          };
        },
      });
    },
  },
  {
    name: "balance",
    command: ["balance"],
    summary: "Check your Tripo account credit balance",
    risk: "read",
    scope: "global",
    input: { type: "object", properties: {} },
    async run(_input, host) {
      const data = await call(host, "account/balance", POLL_FETCH);
      if (typeof data.balance !== "number") throw new Error("Tripo returned an invalid balance");
      const frozen = typeof data.frozen === "number" ? data.frozen : undefined;
      return {
        text: `Tripo balance: ${data.balance} credits${frozen ? ` (${frozen} frozen)` : ""}`,
        data: { balance: data.balance, ...(frozen !== undefined ? { frozen } : {}) },
      };
    },
  },
];
