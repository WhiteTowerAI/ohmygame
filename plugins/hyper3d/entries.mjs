// Hyper3D Rodin for OhMyGame Next, as the OhMyGame app runs it (hyper3d-provider.ts): a GLB from a prompt or from one
// to five pictures of an object, plus texture-only repainting (rodin_texture_only) and account balance checking
// (check_balance). Jobs are submitted as a form, polled until every part is Done, and GLBs fetched from the signed
// download link without auth headers. Requests follow developer.hyper3d.ai.
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const API = "https://api.hyper3d.com/api/v2/";
const KEY = { authorization: "Bearer {{secret:apiKey}}" };
const POLL_MS = 5000;
const REQUEST_TIMEOUT_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const POLL_FETCH = { timeoutMs: REQUEST_TIMEOUT_MS, retries: 3 };
const DOWNLOAD_FETCH = { timeoutMs: DOWNLOAD_TIMEOUT_MS, retries: 3 };
const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const RECEIPTS_DIR = "pending-tasks";
const HEX_KEY = /^[0-9a-f]{64}$/;
const MAX_PICTURES = 5;
const MAX_BYTES = 20 * 1024 * 1024;

// The app's tiers: Gen 2.5 and Gen 2, then the Gen 1/1.5 ones, which make fewer faces.
const TIERS = ["Gen-2.5-Medium", "Gen-2.5-Low", "Gen-2.5-High", "Gen-2.5-Extreme-Low", "Gen-2.5-Extreme-High", "Gen-2", "Sketch", "Regular", "Detail", "Smooth"];
const title = (tier) => `Rodin ${tier.startsWith("Gen-") ? tier.replace("Gen-", "Gen ").replaceAll("-", " ") : `Gen 1/1.5 ${tier}`}`;
const maxFaces = (tier) => (!tier.startsWith("Gen-") ? 200_000 : ["Gen-2.5-High", "Gen-2.5-Extreme-High"].includes(tier) ? 2_000_000 : 1_000_000);
const MIN_FACES = 500;

const ERRORS = {
  API_INSUFFICIENT_FUNDS: "Hyper3D says the account has too few credits.",
  API_OBJECT_NOT_FOUND_ON_IMAGE: "Hyper3D found no object it can model in the picture.",
  IMAGE_CONTENT_VIOLATION: "Hyper3D refused the picture.",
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

const isMissingTaskError = (cause) =>
  cause.status === 404 ||
  cause.status === 410 ||
  (!cause.retryAfter && typeof cause.error === "string" && /not.?found|expired|invalid.*(key|uuid|task)/i.test(cause.error));

/** Hyper3D answers 200 with an `error` when it refuses. Too many jobs at once is a wait, not a failure. */
async function call(host, endpoint, init = {}) {
  let response;
  try {
    response = await host.fetch(API + endpoint, { timeoutMs: REQUEST_TIMEOUT_MS, ...init, headers: { ...KEY, ...init.headers }, signal: host.signal });
  } catch (cause) {
    if (host.signal.aborted) throw cause;
    throw Object.assign(new Error(`Could not reach Hyper3D (${cause instanceof Error ? cause.message : String(cause)})`), { network: true });
  }
  const parsed = await response.json().catch(() => null);
  const body = parsed && typeof parsed === "object" ? parsed : {};
  const refused = body.error && !(Array.isArray(body.error) && !body.error.length);
  if (response.ok && !refused) return body;
  if (response.status === 401 || response.status === 403)
    throw Object.assign(new Error("Hyper3D turned the API key down. Check Hyper3D in Settings → Providers."), { status: response.status });
  if (response.status === 429 || body.error === "API_PARALLELISM_LIMIT_REACHED") {
    const retry = response.headers.get("retry-after");
    const ms = retry ? (/^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now()) : POLL_MS;
    throw Object.assign(new Error("Hyper3D is running as many jobs as the account allows; try again when one finishes."), {
      status: response.status,
      retryAfter: Number.isFinite(ms) ? Math.max(POLL_MS, Math.min(300_000, ms)) : POLL_MS,
    });
  }
  throw Object.assign(
    new Error(ERRORS[String(body.error)] ?? `Hyper3D: ${typeof body.error === "string" ? body.error : typeof body.message === "string" ? body.message : `HTTP ${response.status}`}`),
    { status: response.status, error: body.error },
  );
}

/** Submits (or resumes via receiptKey) a Rodin multipart job, polls until all parts are Done, downloads its GLB, and saves it. */
async function runJob(host, { endpoint, buildForm, sendMessage, workLabel, filenamePrefix, receiptKey }) {
  let saved = receiptKey
    ? await loadReceipt(host, receiptKey, (entry) => typeof entry.uuid === "string" && entry.uuid.length > 0 && typeof entry.subscription === "string" && entry.subscription.length > 0)
    : undefined;
  for (;;) {
    const resumed = Boolean(saved);
    let uuid = saved?.uuid;
    let subscription = saved?.subscription;
    saved = undefined;
    if (resumed) {
      host.progress("Resuming previous task...");
    } else {
      host.progress(sendMessage);
      let submitted;
      try {
        submitted = await call(host, endpoint, { method: "POST", body: buildForm() });
      } catch (cause) {
        // A job may have started (and been paid for) even when the answer was lost.
        if (cause.network) throw new Error("Hyper3D didn't confirm the job; check your Hyper3D dashboard before trying again.");
        throw cause;
      }
      uuid = submitted.uuid;
      subscription = submitted.jobs?.subscription_key;
      if (typeof uuid !== "string" || !uuid || typeof subscription !== "string" || !subscription)
        throw new Error("Hyper3D returned no job to follow; check your Hyper3D dashboard before trying again.");
      if (receiptKey) await saveReceipt(host, receiptKey, { uuid, subscription });
    }

    try {
      // Rodin takes minutes, so the first look costs nothing; after that, every few seconds.
      for (let first = true; ; first = false) {
        if (!first) await wait(POLL_MS, host.signal);
        let status;
        try {
          status = await call(host, "status", { method: "POST", ...POLL_FETCH, headers: { "content-type": "application/json" }, body: JSON.stringify({ subscription_key: subscription }) });
        } catch (cause) {
          if (isMissingTaskError(cause)) throw Object.assign(cause, { terminal: true });
          if (cause.retryAfter) {
            host.progress("Hyper3D is busy; waiting");
            await wait(cause.retryAfter - POLL_MS, host.signal);
            continue;
          }
          throw cause;
        }
        const states = Array.isArray(status.jobs) ? status.jobs.map((job) => job?.status) : [];
        if (!states.length || states.some((state) => !["Waiting", "Generating", "Done", "Failed"].includes(String(state))))
          throw Object.assign(new Error(`Hyper3D says ${states.join(", ") || "nothing about the job"}`), { terminal: true });
        if (states.includes("Failed")) throw Object.assign(new Error("Hyper3D couldn't make this model."), { terminal: true });
        if (states.every((state) => state === "Done")) break;
        host.progress(`Hyper3D is ${states.includes("Generating") ? workLabel : "queued"}`);
      }

      let listed;
      try {
        listed = await call(host, "download", { method: "POST", ...POLL_FETCH, headers: { "content-type": "application/json" }, body: JSON.stringify({ task_uuid: uuid }) });
      } catch (cause) {
        if (isMissingTaskError(cause)) throw Object.assign(cause, { terminal: true });
        throw cause;
      }
      const glb = Array.isArray(listed.list) ? listed.list.find((item) => typeof item?.name === "string" && item.name.toLowerCase().endsWith(".glb")) : undefined;
      if (typeof glb?.url !== "string" || !glb.url.startsWith("https://")) throw Object.assign(new Error("Hyper3D finished without a GLB"), { terminal: true });
      host.progress("Downloading");
      const file = await host.fetch(glb.url, { ...DOWNLOAD_FETCH, signal: host.signal });
      if (!file.ok) throw Object.assign(new Error(`Could not download Hyper3D's model (HTTP ${file.status})`), { status: file.status });
      await host.save(`${filenamePrefix}-${Date.now()}.glb`, await file.arrayBuffer());
      if (receiptKey) await clearReceipt(host, receiptKey);
      return uuid;
    } catch (cause) {
      if (receiptKey) {
        const stale = resumed && (cause.status === 404 || cause.status === 410);
        if (cause.terminal || stale) {
          await clearReceipt(host, receiptKey);
          if (resumed) continue;
        }
      }
      throw cause;
    }
  }
}

export default [
  {
    name: "model",
    command: ["3d"],
    summary: "Make a 3D model (GLB) with Hyper3D Rodin, from a prompt or pictures",
    description:
      "From up to five pictures of one object (a prompt can guide them), or from a prompt alone. Gen 2.5 Medium is the default; Gen 2.5 High and Extreme High make up to 2,000,000 faces, the Gen 1/1.5 tiers up to 200,000. Your Hyper3D account pays in credits per model, about 0.5 (1 for Extreme High); see hyper3d.ai.",
    risk: "paid",
    scope: "project",
    provides: "3d",
    positional: ["prompt"],
    input: {
      type: "object",
      properties: {
        prompt: { type: "string", minLength: 1, description: "What to make; with pictures, what to keep in mind about them" },
        model: { anyOf: TIERS.map((tier) => ({ const: tier, title: title(tier) })), default: "Gen-2.5-Medium" },
        images: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: MAX_PICTURES, description: "Pictures of the object, PNG or JPEG in the project, 20 MB in all" },
        faces: { type: "integer", minimum: MIN_FACES, maximum: 2_000_000, description: "About this many faces (4,000 when not given)" },
        texture: { type: "boolean", default: true, description: "Paint it" },
        pbr: { type: "boolean", default: false, description: "Physically based materials instead of shaded colours" },
        pose: { type: "boolean", default: false, description: "Stand a character in a T-pose" },
      },
      allOf: TIERS.map((tier) => ({
        if: { properties: { model: { const: tier } }, required: ["model"] },
        // oxlint-disable-next-line unicorn/no-thenable
        then: {
          properties: {
            faces: { minimum: MIN_FACES, maximum: maxFaces(tier) },
          },
        },
      })),
    },
    async run(input, host) {
      const tier = input.model ?? "Gen-2.5-Medium";
      if (!TIERS.includes(tier)) throw new Error(`Hyper3D has no model ${tier}; it has ${TIERS.join(", ")}`);
      const faces = input.faces ?? 4000;
      if (faces < MIN_FACES || faces > maxFaces(tier)) throw new Error(`${title(tier)} makes ${MIN_FACES} to ${maxFaces(tier).toLocaleString("en-US")} faces`);
      const images = input.images ?? [];
      const prompt = input.prompt?.trim();
      if (!images.length && !prompt) throw new Error("Give a prompt or a picture");
      const texture = input.texture ?? true;
      const pbr = Boolean(input.pbr);
      const pose = Boolean(input.pose);
      const pictures = [];
      let size = 0;
      for (const file of images) {
        const type = /\.png$/i.test(file) ? "image/png" : /\.jpe?g$/i.test(file) ? "image/jpeg" : undefined;
        if (!type) throw new Error(`Hyper3D takes PNG or JPEG pictures, not ${file}`);
        const bytes = await host.read(file);
        size += bytes.byteLength;
        if (size > MAX_BYTES) throw new Error("Hyper3D takes at most 20 MB of pictures in all");
        pictures.push({ type, bytes, sha256: sha256(bytes) });
      }
      const receiptKey = sha256(
        canonical({
          project: host.project ?? "",
          entry: "model",
          tier,
          faces,
          prompt,
          texture,
          pbr,
          pose,
          images: pictures.map((pic) => ({ type: pic.type, sha256: pic.sha256 })),
        }),
      );
      const uuid = await runJob(host, {
        endpoint: "rodin",
        receiptKey,
        sendMessage: pictures.length ? "Sending the pictures to Hyper3D" : "Sending to Hyper3D",
        workLabel: "making the model",
        filenamePrefix: `rodin-${tier}`,
        buildForm() {
          const form = new FormData();
          for (const [index, pic] of pictures.entries())
            form.append("images", new Blob([pic.bytes], { type: pic.type }), `reference-${index}.${pic.type === "image/png" ? "png" : "jpg"}`);
          if (prompt) form.set("prompt", prompt);
          if (pose) form.set("TAPose", "true");
          form.set("tier", tier);
          if (tier.startsWith("Gen-2.5-")) form.set("texture_mode", "medium");
          form.set("geometry_file_format", "glb");
          form.set("mesh_mode", "Raw");
          form.set("quality_override", String(faces));
          form.set("material", !texture ? "None" : pbr ? "PBR" : "Shaded");
          return form;
        },
      });
      return { text: `Made it with ${title(tier)}:`, data: { model: tier, task: uuid } };
    },
  },
  {
    name: "retexture",
    command: ["retexture"],
    summary: "Repaint an existing 3D model (GLB) with Hyper3D Rodin from a reference picture",
    description: "Takes a .glb model and one PNG or JPEG reference picture in the project, paints new PBR or shaded textures via Rodin's texture-only endpoint, and saves the textured GLB.",
    risk: "paid",
    scope: "project",
    positional: ["file", "image"],
    input: {
      type: "object",
      properties: {
        file: { type: "string", minLength: 1, description: "Source .glb model in the project" },
        image: { type: "string", minLength: 1, description: "Reference picture in the project, PNG or JPEG (up to 20 MB)" },
        prompt: { type: "string", minLength: 1, description: "Optional prompt guiding the texture" },
        pbr: { type: "boolean", default: false, description: "Physically based materials instead of shaded colours" },
        resolution: { enum: ["Basic", "High"], default: "Basic", description: "Texture resolution" },
      },
      required: ["file", "image"],
    },
    async run(input, host) {
      const file = input.file?.trim();
      const image = input.image?.trim();
      if (!file || !/\.glb$/i.test(file)) throw new Error(`Hyper3D retexture takes a .glb model, not ${file ?? "nothing"}`);
      const imageType = image && (/\.png$/i.test(image) ? "image/png" : /\.jpe?g$/i.test(image) ? "image/jpeg" : undefined);
      if (!image || !imageType) throw new Error(`Hyper3D takes PNG or JPEG pictures, not ${image ?? "nothing"}`);
      const [modelBytes, imageBytes] = await Promise.all([host.read(file), host.read(image)]);
      if (imageBytes.byteLength > MAX_BYTES) throw new Error("Hyper3D takes at most 20 MB of pictures in all");
      const prompt = input.prompt?.trim();
      const pbr = Boolean(input.pbr);
      const resolution = input.resolution ?? "Basic";
      const receiptKey = sha256(
        canonical({
          project: host.project ?? "",
          entry: "retexture",
          model: sha256(modelBytes),
          image: { type: imageType, sha256: sha256(imageBytes) },
          prompt,
          pbr,
          resolution,
        }),
      );
      const uuid = await runJob(host, {
        endpoint: "rodin_texture_only",
        receiptKey,
        sendMessage: "Sending to Hyper3D",
        workLabel: "retexturing the model",
        filenamePrefix: "rodin-retexture",
        buildForm() {
          const form = new FormData();
          form.append("model", new Blob([modelBytes], { type: "model/gltf-binary" }), "model.glb");
          form.append("image", new Blob([imageBytes], { type: imageType }), `reference-0.${imageType === "image/png" ? "png" : "jpg"}`);
          if (prompt) form.set("prompt", prompt);
          form.set("geometry_file_format", "glb");
          form.set("material", pbr ? "PBR" : "Shaded");
          form.set("resolution", resolution);
          return form;
        },
      });
      return { text: "Retextured it with Hyper3D Rodin:", data: { task: uuid } };
    },
  },
  {
    name: "balance",
    command: ["balance"],
    summary: "Check your Hyper3D account credit balance",
    risk: "read",
    scope: "global",
    input: { type: "object", properties: {} },
    async run(_input, host) {
      const body = await call(host, "check_balance", POLL_FETCH);
      if (typeof body.balance !== "number") throw new Error("Hyper3D returned an invalid balance");
      return { text: `Hyper3D balance: ${body.balance} credits`, data: { balance: body.balance } };
    },
  },
];
