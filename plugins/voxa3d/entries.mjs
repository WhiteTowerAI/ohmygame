// Voxa3D for OhMyGame Next: a GLB from a prompt or one picture, plus optional remesh, retexture, rigging, and
// animation on Voxa3D-generated models. The engine puts the API key in for voxa3d.ai; GLB downloads go without it.
// Every creation request sends a stable Idempotency-Key reused across transient submission retries.
import { randomUUID } from "node:crypto";

const API = "https://voxa3d.ai/openapi/v1/";
const KEY = { authorization: "Bearer {{secret:apiKey}}", accept: "application/json" };
const POLL_MS = 3000;
const REQUEST_TIMEOUT_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const DOWNLOAD_FETCH = { timeoutMs: DOWNLOAD_TIMEOUT_MS, retries: 3 };
const MAX_SUBMIT_RETRIES = 2;
const MAX_POLL_FAILURES = 4;

const wait = (ms, signal) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), reject(signal.reason ?? new Error("Cancelled"))), { once: true });
  });

function retryDelay(response, fallbackMs) {
  const retry = response.headers.get("retry-after");
  if (!retry) return fallbackMs;
  const seconds = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
  return Number.isFinite(seconds) ? Math.max(1000, Math.min(60_000, seconds)) : fallbackMs;
}

async function call(host, path, init = {}) {
  let response;
  try {
    response = await host.fetch(API + path, {
      timeoutMs: REQUEST_TIMEOUT_MS,
      ...init,
      redirect: "error",
      headers: { ...KEY, ...init.headers },
      signal: host.signal,
    });
  } catch (cause) {
    if (host.signal.aborted) throw cause;
    throw Object.assign(new Error(`Could not reach Voxa3D (${cause instanceof Error ? cause.message : String(cause)})`), { retryable: true });
  }
  const body = await response.json().catch(() => ({}));
  if (response.ok) return body;
  const err = body?.error && typeof body.error === "object" ? body.error : {};
  const code = typeof err.code === "string" ? err.code : "";
  if (response.status === 401) throw new Error("Voxa3D turned the API key down. Check it with `omg plugin config voxa3d apiKey <value>`.");
  if (response.status === 403) throw new Error("Voxa3D refused this request; check your account status and permissions.");
  if (response.status === 402 || code === "insufficient_credits") throw new Error("Voxa3D says the account has no credits left.");
  if (code === "feature_disabled") {
    throw new Error(`Voxa3D: ${typeof err.message === "string" ? err.message : "This capability is temporarily unavailable"} (feature_disabled; try mode "mesh" or "textured").`);
  }
  if (response.status === 429 || response.status === 503) {
    const retryAfter = response.headers.get("retry-after");
    const detail = [
      `HTTP ${response.status}`,
      code,
      typeof err.message === "string" ? err.message : typeof err.reason === "string" ? err.reason : "",
      retryAfter ? `retry-after=${retryAfter}` : "",
      typeof err.request_id === "string" ? `request_id=${err.request_id}` : "",
    ].filter(Boolean).join(", ");
    throw Object.assign(new Error(`Voxa3D is limiting requests or busy (${detail}).`), {
      retryable: true,
      retryAfterMs: retryDelay(response, POLL_MS),
    });
  }
  if (response.status >= 500) {
    throw Object.assign(new Error(`Voxa3D HTTP ${response.status}${code ? ` (${code})` : ""}`), { retryable: true });
  }
  const detail = [code, typeof err.reason === "string" ? err.reason : "", typeof err.param === "string" ? `param=${err.param}` : ""].filter(Boolean).join(", ");
  throw new Error(`Voxa3D: ${detail || `HTTP ${response.status}`}`);
}

/** Submits a paid creation task with one stable Idempotency-Key reused across transient retries. */
async function submit(host, endpoint, payload) {
  const key = randomUUID();
  const body = JSON.stringify(payload);
  for (let attempt = 0; ; attempt++) {
    try {
      const created = await call(host, endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": key },
        body,
      });
      if (typeof created.id !== "string" || !created.id) throw new Error("Voxa3D returned no task ID");
      return created.id;
    } catch (cause) {
      if (!cause?.retryable || attempt >= MAX_SUBMIT_RETRIES) throw cause;
      await wait(cause.retryAfterMs ?? POLL_MS * (attempt + 1), host.signal);
    }
  }
}

/** Uploads a project PNG or JPEG for a reusable Voxa3D image_id (free). */
async function uploadImage(host, file) {
  const type = /\.png$/i.test(file) ? "image/png" : /\.jpe?g$/i.test(file) ? "image/jpeg" : undefined;
  if (!type) throw new Error(`Voxa3D takes PNG or JPEG pictures, not ${file}`);
  const bytes = await host.read(file);
  if (bytes.byteLength > 20 * 1024 * 1024) throw new Error(`${file} is over 20 MB`);
  const form = new FormData();
  form.set("file", new Blob([bytes], { type }), type === "image/png" ? "reference.png" : "reference.jpg");
  const uploaded = await call(host, "images", { method: "POST", body: form });
  if (typeof uploaded.id !== "string" || !uploaded.id) throw new Error("Voxa3D returned no image ID");
  return uploaded.id;
}

/** Polls a Voxa3D task using server long-polling (?wait=20) until it reaches a terminal state. */
async function pollTask(host, taskId, label) {
  for (let failures = 0; ; ) {
    let state;
    try {
      state = await call(host, `tasks/${encodeURIComponent(taskId)}?wait=20`);
      failures = 0;
    } catch (cause) {
      if (!cause?.retryable || ++failures >= MAX_POLL_FAILURES) throw cause;
      await wait(cause.retryAfterMs ?? POLL_MS, host.signal);
      continue;
    }
    const status = String(state.status ?? "").toUpperCase();
    if (status === "SUCCEEDED") return state;
    if (status === "FAILED" || status === "CANCELED" || status === "CANCELLED") {
      const err = state.task_error && typeof state.task_error === "object" ? state.task_error : {};
      const detail = [err.code, err.next_action].filter(Boolean).join(" / ");
      throw new Error(`Voxa3D task ${status.toLowerCase()}${detail ? `: ${detail}` : ""}`);
    }
    const pct = typeof state.progress === "number" ? ` (${state.progress}%)` : "";
    host.progress(`${label}${pct}`);
    await wait(POLL_MS, host.signal);
  }
}

const MAX_GLB_BYTES = 200 * 1024 * 1024;

function modelUrlOf(state) {
  return state?.result?.model_url ?? state?.model_urls?.glb;
}

function modelIdOf(state) {
  if (typeof state?.result?.model_id === "string" && state.result.model_id) return state.result.model_id;
  if (typeof state?.model_id === "string" && state.model_id) return state.model_id;
  return undefined;
}

/** Reads a fetch Response body up to `maxBytes`, aborting early if either Content-Length or streamed bytes exceed it. */
async function readBoundedBytes(response, maxBytes, label) {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`${label} exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB download limit`);
  }
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) throw new Error(`${label} exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB download limit`);
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`${label} exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB download limit`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Downloads a signed GLB URL without forwarding the API key, enforces a 200 MB cap, and checks its glTF magic header. */
async function downloadGlb(host, url, filename) {
  if (typeof url !== "string" || !url.startsWith("https://")) throw new Error("Voxa3D finished without a GLB link");
  host.progress("Downloading GLB");
  const response = await host.fetch(url, { ...DOWNLOAD_FETCH, signal: host.signal });
  if (!response.ok) throw new Error(`Could not download Voxa3D's model (HTTP ${response.status})`);
  const bytes = await readBoundedBytes(response, MAX_GLB_BYTES, "Voxa3D's GLB");
  const header = Buffer.from(bytes.subarray(0, 4)).toString("latin1");
  if (header !== "glTF") throw new Error("Voxa3D download is not a valid GLB file");
  await host.save(filename, bytes);
}

export default [
  {
    name: "model",
    command: ["3d"],
    summary: "Make a 3D model (GLB) with Voxa3D, from a prompt or a picture",
    description:
      "Generates an original GLB from a text prompt or one reference image (PNG/JPEG in the project). Set texture=true for PBR textured models or texture=false for untextured mesh geometry. Your Voxa3D account pays in credits per task; see voxa3d.ai.",
    risk: "paid",
    scope: "project",
    provides: "3d",
    positional: ["prompt"],
    input: {
      type: "object",
      properties: {
        prompt: { type: "string", minLength: 1, maxLength: 2000, description: "What to make, when no picture is given" },
        images: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 1, description: "One reference picture of the object (PNG or JPEG in the project)" },
        mode: { enum: ["textured", "mesh"], description: "Generation mode: textured 4K PBR (35 credits) or mesh geometry only (25 credits)" },
        texture: { type: "boolean", default: true, description: "Used when mode is omitted: true picks textured (35 credits), false picks mesh (25 credits)" },
      },
    },
    async run(input, host) {
      const images = input.images ?? [];
      const prompt = input.prompt?.trim() ?? "";
      if (!images.length && !prompt) throw new Error("Give a prompt or a picture");
      const mode = input.mode ?? (input.texture === false ? "mesh" : "textured");
      let task;
      if (images.length) {
        host.progress("Uploading the picture to Voxa3D");
        const imageId = await uploadImage(host, images[0]);
        host.progress("Submitting image-to-3D task to Voxa3D");
        task = await submit(host, "image-to-3d", { image_id: imageId, mode });
      } else {
        host.progress("Submitting text-to-3D task to Voxa3D");
        task = await submit(host, "text-to-3d", { prompt, mode });
      }
      const state = await pollTask(host, task, "Voxa3D is making the model");
      await downloadGlb(host, modelUrlOf(state), `voxa3d-${mode}-${Date.now()}.glb`);
      let modelId = modelIdOf(state);
      if (!modelId) {
        const beta = await call(host, `tasks/${encodeURIComponent(task)}?include_beta=true`).catch(() => ({}));
        modelId = modelIdOf(beta);
      }
      return { text: `Made it with Voxa3D (${mode}):`, data: { mode, task, ...(modelId ? { modelId } : {}) } };
    },
  },
  {
    name: "remesh",
    command: ["remesh"],
    summary: "Remesh / decimate a Voxa3D model by target face count or quality",
    description: "Takes a Voxa3D model_id from a prior Voxa3D task and generates a lighter GLB. Specify either targetFaces or quality.",
    risk: "paid",
    scope: "project",
    input: {
      type: "object",
      required: ["modelId"],
      properties: {
        modelId: { type: "string", minLength: 1, description: "Voxa3D model_id from a prior task" },
        targetFaces: { type: "integer", minimum: 100, maximum: 500_000, description: "Target triangle count (mutually exclusive with quality)" },
        quality: { enum: ["low", "medium", "high", "ultra"], description: "Quality preset when targetFaces is not set" },
      },
    },
    async run(input, host) {
      if (input.targetFaces !== undefined && input.quality !== undefined) throw new Error("Pass either targetFaces or quality, not both");
      const payload = {
        model_id: input.modelId,
        ...(input.targetFaces !== undefined ? { target_faces: input.targetFaces } : { quality: input.quality ?? "medium" }),
      };
      host.progress("Submitting remesh task to Voxa3D");
      const task = await submit(host, "remesh", payload);
      const state = await pollTask(host, task, "Voxa3D is remeshing");
      await downloadGlb(host, modelUrlOf(state), `voxa3d-remesh-${Date.now()}.glb`);
      return { text: "Remeshed with Voxa3D:", data: { task, modelId: modelIdOf(state) } };
    },
  },
  {
    name: "texture",
    command: ["texture"],
    summary: "Retexture an existing Voxa3D model using a reference image",
    description: "Uploads a reference image and applies new PBR textures (with regenerated UVs) to a Voxa3D model_id.",
    risk: "paid",
    scope: "project",
    input: {
      type: "object",
      required: ["modelId", "image"],
      properties: {
        modelId: { type: "string", minLength: 1, description: "Voxa3D model_id from a prior task" },
        image: { type: "string", minLength: 1, description: "Reference PNG or JPEG in the project" },
      },
    },
    async run(input, host) {
      host.progress("Uploading reference image to Voxa3D");
      const imageId = await uploadImage(host, input.image);
      host.progress("Submitting texture task to Voxa3D");
      const task = await submit(host, "texture", { model_id: input.modelId, image_id: imageId });
      const state = await pollTask(host, task, "Voxa3D is retexturing");
      await downloadGlb(host, modelUrlOf(state), `voxa3d-textured-${Date.now()}.glb`);
      return { text: "Retextured with Voxa3D:", data: { task, modelId: modelIdOf(state) } };
    },
  },
  {
    name: "rig",
    command: ["rig"],
    summary: "Auto-rig a Voxa3D character model for animation",
    description: "Rigs a Voxa3D model_id (under 200,000 triangles; remesh first if heavier) and returns the rigged model_id for animations.",
    risk: "paid",
    scope: "project",
    input: {
      type: "object",
      required: ["modelId"],
      properties: {
        modelId: { type: "string", minLength: 1, description: "Voxa3D model_id to rig" },
      },
    },
    async run(input, host) {
      host.progress("Submitting rigging task to Voxa3D");
      const task = await submit(host, "rigging", { model_id: input.modelId });
      const state = await pollTask(host, task, "Voxa3D is rigging the character");
      const glbUrl = modelUrlOf(state);
      const modelId = modelIdOf(state);
      if (glbUrl) {
        await downloadGlb(host, glbUrl, `voxa3d-rigged-${Date.now()}.glb`);
        return { text: "Rigged with Voxa3D:", data: { task, ...(modelId ? { modelId } : {}) } };
      }
      if (!modelId) throw new Error("Voxa3D finished rigging without a rigged model_id or GLB");
      return { text: `Rigged with Voxa3D (modelId: ${modelId})`, data: { task, modelId } };
    },
  },
  {
    name: "animate",
    command: ["animate"],
    summary: "Generate an animation on a rigged Voxa3D model",
    description: "Takes a rigged model_id from `voxa3d rig` and applies either a preset (e.g. walk) or a motion prompt.",
    risk: "paid",
    scope: "project",
    input: {
      type: "object",
      required: ["modelId"],
      properties: {
        modelId: { type: "string", minLength: 1, description: "Rigged Voxa3D model_id returned by rig" },
        preset: { type: "string", minLength: 1, description: "Motion preset name (e.g. walk; mutually exclusive with prompt)" },
        prompt: { type: "string", minLength: 1, description: "Motion description (mutually exclusive with preset)" },
      },
    },
    async run(input, host) {
      if (input.preset && input.prompt) throw new Error("Pass either preset or prompt, not both");
      if (!input.preset && !input.prompt) throw new Error("Pass a preset (e.g. walk) or a prompt");
      const payload = {
        model_id: input.modelId,
        ...(input.preset ? { preset: input.preset } : { prompt: input.prompt }),
      };
      host.progress("Submitting animation task to Voxa3D");
      const task = await submit(host, "animations", payload);
      const state = await pollTask(host, task, "Voxa3D is animating the character");
      await downloadGlb(host, modelUrlOf(state), `voxa3d-anim-${Date.now()}.glb`);
      return { text: "Animated with Voxa3D:", data: { task, modelId: modelIdOf(state) } };
    },
  },
];
