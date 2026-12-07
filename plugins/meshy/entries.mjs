// Meshy for OhMyGame Next, as the OhMyGame app runs it (meshy-provider.ts): a GLB from a prompt (text-to-3d: a
// preview, then a refine that adds the texture) or from one to four pictures (image-to-3d, multi-image-to-3d). Each is
// a task: submit, poll until it succeeds or fails, download the GLB. The engine puts the key in for api.meshy.ai; the
// download goes without it. Requests follow docs.meshy.ai.
const API = "https://api.meshy.ai/openapi";
const KEY = { authorization: "Bearer {{secret:apiKey}}" };
const POLL_MS = 2000;
/** Status checks that may fail to connect in a row before the task is given up: one dropped request shouldn't lose a paid task. */
const MAX_POLL_FAILURES = 3;

// The app's presets: Meshy 6 and later take up to four pictures; T2.5 is the low-poly "smart topology" model.
const MODELS = {
  latest: { title: "Meshy Latest", pictures: 4, faces: [100, 300_000, 30_000] },
  "meshy-7.1": { title: "Meshy 7.1", pictures: 4, faces: [100, 300_000, 30_000] },
  "meshy-6": { title: "Meshy 6", pictures: 4, faces: [100, 300_000, 30_000] },
  "meshy-6-lite": { title: "Meshy 6 Lite", pictures: 4, faces: [100, 300_000, 30_000] },
  "meshy-t2.5": { title: "Meshy T2.5 (low poly)", pictures: 1, faces: [100, 30_000, 15_000], smart: true },
};

const wait = (ms, signal) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), reject(signal.reason ?? new Error("Cancelled"))), { once: true });
  });

/** A picture in the project as a data URI, which Meshy takes in place of a link. */
async function dataUri(host, file) {
  if (!/\.(png|jpe?g)$/i.test(file)) throw new Error(`Meshy takes PNG or JPEG pictures, not ${file}`);
  const bytes = await host.read(file);
  return `data:${/\.png$/i.test(file) ? "image/png" : "image/jpeg"};base64,${Buffer.from(bytes).toString("base64")}`;
}

async function call(host, url, init = {}) {
  let response;
  try {
    response = await host.fetch(url, { ...init, headers: { ...KEY, ...init.headers }, signal: host.signal });
  } catch (cause) {
    if (host.signal.aborted) throw cause;
    throw Object.assign(new Error(`Could not reach Meshy (${cause instanceof Error ? cause.message : String(cause)})`), { network: true });
  }
  const body = await response.json().catch(() => ({}));
  if (response.ok) return body;
  if (response.status === 401 || response.status === 403) throw new Error("Meshy turned the API key down. Check it with `omg plugin config meshy apiKey <value>`.");
  if (response.status === 402) throw new Error("Meshy says the account has no credits left.");
  if (response.status === 429) throw new Error("Meshy is limiting requests; try again in a minute.");
  throw new Error(`Meshy HTTP ${response.status}: ${typeof body.message === "string" ? body.message : "request failed"}`);
}

/** Submits a task at `url` and waits for it. */
async function task(host, url, body, label) {
  const created = await call(host, url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const id = typeof created.result === "string" ? created.result : typeof created.id === "string" ? created.id : undefined;
  if (!id) throw new Error("Meshy returned no task");
  let failures = 0;
  for (;;) {
    let state;
    try {
      state = await call(host, `${url}/${encodeURIComponent(id)}`);
      failures = 0;
    } catch (cause) {
      if (!cause.network || ++failures >= MAX_POLL_FAILURES) throw cause;
      await wait(POLL_MS, host.signal);
      continue;
    }
    const status = String(state.status ?? "").toUpperCase();
    if (status === "SUCCEEDED" || status === "COMPLETED") return { id, state };
    if (status === "FAILED" || status === "CANCELED" || status === "CANCELLED") throw new Error(`Meshy: ${state.task_error?.message || state.message || `the task ${status.toLowerCase()}`}`);
    host.progress(`${label}${typeof state.progress === "number" ? ` (${state.progress}%)` : ""}`);
    await wait(POLL_MS, host.signal);
  }
}

export default [
  {
    name: "model",
    command: ["3d"],
    summary: "Make a 3D model (GLB) with Meshy, from a prompt or pictures",
    description:
      "From pictures of one object on a plain background (Meshy 6 and later take up to four views, T2.5 one), or from a prompt of up to 800 characters, which is made in two steps: the shape, then its texture. Meshy T2.5 makes low-poly models. Your Meshy account pays in credits per model; see meshy.ai/pricing.",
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
      let done;
      if (images.length) {
        if (images.length > model.pictures) throw new Error(`${model.title} takes ${model.pictures === 1 ? "one picture" : `1 to ${model.pictures} pictures`}`);
        const uris = await Promise.all(images.map((file) => dataUri(host, file)));
        host.progress("Sending to Meshy");
        const common = { ai_model: id, should_texture: texture, enable_pbr: pbr, target_polycount: faces, ...(model.smart ? { model_type: "smart-topology" } : { should_remesh: true, topology: "triangle" }) };
        done = model.smart
          ? await task(host, `${API}/v1/image-to-3d`, { image_url: uris[0], ...common }, "Meshy is making the model")
          : await task(host, `${API}/v1/multi-image-to-3d`, { image_urls: uris, ...common }, "Meshy is making the model");
      } else {
        if (!input.prompt?.trim()) throw new Error("Give a prompt or a picture");
        host.progress("Sending to Meshy");
        const url = `${API}/v2/text-to-3d`;
        done = await task(host, url, { mode: "preview", prompt: input.prompt, ai_model: id, model_type: model.smart ? "smart-topology" : "standard", ...(model.smart ? {} : { should_remesh: true }), target_polycount: faces, topology: "triangle" }, "Meshy is making the shape");
        if (texture) done = await task(host, url, { mode: "refine", preview_task_id: done.id, enable_pbr: pbr }, "Meshy is painting it");
      }
      const glb = done.state.model_urls?.glb;
      if (typeof glb !== "string" || !glb.startsWith("https://")) throw new Error("Meshy finished without a GLB");
      host.progress("Downloading");
      const file = await host.fetch(glb, { signal: host.signal });
      if (!file.ok) throw new Error(`Could not download Meshy's model (HTTP ${file.status})`);
      await host.save(`${id}-${Date.now()}.glb`, await file.arrayBuffer());
      return { text: `Made it with Meshy ${model.title}:`, data: { model: id, task: done.id } };
    },
  },
];
