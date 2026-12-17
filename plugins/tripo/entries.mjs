// Tripo for OhMyGame Next, as the OhMyGame app runs it (tripo-provider.ts): a GLB from a prompt, one picture or up to
// four views (front, left, back, right). Pictures are uploaded first for a file token; then a task is submitted and
// polled until it succeeds or fails, and its GLB downloaded. The engine puts the key in for openapi.tripo3d.ai; the
// download goes without it. Requests follow developers.tripo3d.ai.
const API = "https://openapi.tripo3d.ai/v3/";
const KEY = { authorization: "Bearer {{secret:apiKey}}" };
const POLL_MS = 2000;
const MAX_POLL_FAILURES = 3;
const VIEWS = ["front", "left", "back", "right"];

// The app's presets.
const MODELS = {
  "P1-20260311": { title: "Tripo P1", faces: [50, 20_000, 4_000] },
  "v3.1-20260211": { title: "Tripo V3.1", faces: [100, 1_500_000, 30_000] },
  "P2-20260801": { title: "Tripo P2 (preview)", faces: [48, 50_000, 4_000] },
  "v3.0-20250812": { title: "Tripo V3.0", faces: [100, 1_000_000, 30_000] },
  "v2.5-20250123": { title: "Tripo V2.5", faces: [100, 500_000, 30_000] },
};

const wait = (ms, signal) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), reject(signal.reason ?? new Error("Cancelled"))), { once: true });
  });

/** Tripo answers { code: 0, data } when it went well. */
async function call(host, path, init = {}) {
  let response;
  try {
    response = await host.fetch(API + path, { ...init, headers: { ...KEY, ...init.headers }, signal: host.signal });
  } catch (cause) {
    if (host.signal.aborted) throw cause;
    throw Object.assign(new Error(`Could not reach Tripo (${cause instanceof Error ? cause.message : String(cause)})`), { network: true });
  }
  const body = await response.json().catch(() => ({}));
  if (response.ok && body.code === 0 && body.data && typeof body.data === "object") return body.data;
  if (response.status === 401 || body.code === 1000 || body.code === 1001) throw new Error("Tripo turned the API key down. Check it with `omg plugin config tripo apiKey <value>`.");
  if (response.status === 429 || body.code === 2000) throw new Error("Tripo is limiting requests; try again in a minute.");
  if (body.code === 2010) throw new Error("Tripo says the account has no credits left.");
  throw new Error(`Tripo: ${typeof body.message === "string" ? body.message : `HTTP ${response.status}`}`);
}

/** A picture in the project, uploaded for the token a task takes. */
async function upload(host, file) {
  const type = /\.png$/i.test(file) ? "image/png" : /\.jpe?g$/i.test(file) ? "image/jpeg" : undefined;
  if (!type) throw new Error(`Tripo takes PNG or JPEG pictures, not ${file}`);
  const bytes = await host.read(file);
  if (bytes.byteLength > 20 * 1024 * 1024) throw new Error(`${file} is over Tripo's 20 MB`);
  const form = new FormData();
  form.set("file", new Blob([bytes], { type }), type === "image/png" ? "reference.png" : "reference.jpg");
  const uploaded = await call(host, "files", { method: "POST", body: form });
  if (typeof uploaded.file_token !== "string" || !uploaded.file_token) throw new Error("Tripo returned no upload token");
  return uploaded.file_token;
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
    },
    async run(input, host) {
      const id = input.model ?? "P1-20260311";
      const model = MODELS[id];
      if (!model) throw new Error(`Tripo has no model ${id}; it has ${Object.keys(MODELS).join(", ")}`);
      const [min, max, fallback] = model.faces;
      const faces = input.faces ?? fallback;
      if (faces < min || faces > max) throw new Error(`${model.title} makes ${min.toLocaleString("en-US")} to ${max.toLocaleString("en-US")} faces`);
      const texture = input.texture ?? true;
      const images = input.images ?? [];
      if (!images.length && !input.prompt?.trim()) throw new Error("Give a prompt or a picture");
      host.progress(images.length ? "Uploading the pictures to Tripo" : "Sending to Tripo");
      const tokens = [];
      for (const file of images) tokens.push(await upload(host, file));
      const kind = !tokens.length ? "text-to-model" : tokens.length === 1 ? "image-to-model" : "multiview-to-model";
      const body = {
        model: id,
        face_limit: faces,
        texture,
        pbr: texture && (input.pbr ?? false),
        ...(!tokens.length ? { prompt: input.prompt } : tokens.length === 1 ? { input: tokens[0] } : { inputs: tokens.map((token, index) => ({ [VIEWS[index]]: token })) }),
      };
      const submitted = await call(host, `generation/${kind}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const task = submitted.task_id;
      if (typeof task !== "string" || !task) throw new Error("Tripo returned no task");
      let state;
      for (let failures = 0; ; ) {
        try {
          state = await call(host, `tasks/${encodeURIComponent(task)}`);
          failures = 0;
        } catch (cause) {
          if (!cause.network || ++failures >= MAX_POLL_FAILURES) throw cause;
          await wait(POLL_MS, host.signal);
          continue;
        }
        if (state.status === "success") break;
        if (["failed", "cancelled", "canceled", "banned", "expired"].includes(String(state.status))) throw new Error(`Tripo: ${state.error_message || `the task ${state.status}`}`);
        if (!["queued", "running"].includes(String(state.status))) throw new Error(`Tripo says ${state.status}`);
        host.progress(`Tripo is ${state.status === "queued" ? "queued" : "making the model"}${typeof state.progress === "number" ? ` (${state.progress}%)` : ""}`);
        await wait(POLL_MS, host.signal);
      }
      const url = state.output?.model_url;
      if (typeof url !== "string" || !url.startsWith("https://")) throw new Error("Tripo finished without a GLB");
      host.progress("Downloading");
      const file = await host.fetch(url, { signal: host.signal });
      if (!file.ok) throw new Error(`Could not download Tripo's model (HTTP ${file.status})`);
      await host.save(`tripo-${id}-${Date.now()}.glb`, await file.arrayBuffer());
      return { text: `Made it with ${model.title}:`, data: { model: id, task } };
    },
  },
];
