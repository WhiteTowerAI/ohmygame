// Hyper3D Rodin for OhMyGame Next, as the OhMyGame app runs it (hyper3d-provider.ts): a GLB from a prompt or from one
// to five pictures of an object. The job is submitted as a form, its status polled until every part is Done, and the
// GLB fetched from the link Hyper3D hands out. The engine puts the key in for Hyper3D's API; the download goes
// without it. Requests follow developer.hyper3d.ai.
const API = "https://api.hyper3d.com/api/v2/";
const KEY = { authorization: "Bearer {{secret:apiKey}}" };
const POLL_MS = 5000;
const MAX_POLL_FAILURES = 3;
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
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), reject(signal.reason ?? new Error("Cancelled"))), { once: true });
  });

/** Hyper3D answers 200 with an `error` when it refuses. Too many jobs at once is a wait, not a failure. */
async function call(host, path, init = {}) {
  let response;
  try {
    response = await host.fetch(API + path, { ...init, headers: { ...KEY, ...init.headers }, signal: host.signal });
  } catch (cause) {
    if (host.signal.aborted) throw cause;
    throw Object.assign(new Error(`Could not reach Hyper3D (${cause instanceof Error ? cause.message : String(cause)})`), { network: true });
  }
  const body = await response.json().catch(() => ({}));
  const refused = body.error && !(Array.isArray(body.error) && !body.error.length);
  if (response.ok && !refused) return body;
  if (response.status === 401 || response.status === 403) throw new Error("Hyper3D turned the API key down. Check it with `omg plugin config hyper3d apiKey <value>`.");
  if (response.status === 429 || body.error === "API_PARALLELISM_LIMIT_REACHED") {
    const retry = response.headers.get("retry-after");
    const ms = retry ? (/^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now()) : POLL_MS;
    throw Object.assign(new Error("Hyper3D is running as many jobs as the account allows; try again when one finishes."), { retryAfter: Number.isFinite(ms) ? Math.max(POLL_MS, Math.min(300_000, ms)) : POLL_MS });
  }
  throw new Error(ERRORS[String(body.error)] ?? `Hyper3D: ${typeof body.error === "string" ? body.error : typeof body.message === "string" ? body.message : `HTTP ${response.status}`}`);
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
      const form = new FormData();
      let size = 0;
      for (const [index, file] of images.entries()) {
        const type = /\.png$/i.test(file) ? "image/png" : /\.jpe?g$/i.test(file) ? "image/jpeg" : undefined;
        if (!type) throw new Error(`Hyper3D takes PNG or JPEG pictures, not ${file}`);
        const bytes = await host.read(file);
        size += bytes.byteLength;
        if (size > MAX_BYTES) throw new Error("Hyper3D takes at most 20 MB of pictures in all");
        form.append("images", new Blob([bytes], { type }), `reference-${index}.${type === "image/png" ? "png" : "jpg"}`);
      }
      if (prompt) form.set("prompt", prompt);
      if (input.pose) form.set("TAPose", "true");
      form.set("tier", tier);
      if (tier.startsWith("Gen-2.5-")) form.set("texture_mode", "medium");
      form.set("geometry_file_format", "glb");
      form.set("mesh_mode", "Raw");
      form.set("quality_override", String(faces));
      form.set("material", !texture ? "None" : input.pbr ? "PBR" : "Shaded");

      host.progress(images.length ? "Sending the pictures to Hyper3D" : "Sending to Hyper3D");
      let submitted;
      try {
        submitted = await call(host, "rodin", { method: "POST", body: form });
      } catch (cause) {
        // A job may have started (and been paid for) even when the answer was lost.
        if (cause.network) throw new Error("Hyper3D didn't confirm the job; check your Hyper3D dashboard before trying again.");
        throw cause;
      }
      const uuid = submitted.uuid;
      const subscription = submitted.jobs?.subscription_key;
      if (typeof uuid !== "string" || !uuid || typeof subscription !== "string" || !subscription) throw new Error("Hyper3D returned no job to follow; check your Hyper3D dashboard before trying again.");

      // Rodin takes minutes, so the first look costs nothing; after that, every few seconds.
      for (let failures = 0, first = true; ; first = false) {
        if (!first) await wait(POLL_MS, host.signal);
        let status;
        try {
          status = await call(host, "status", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ subscription_key: subscription }) });
          failures = 0;
        } catch (cause) {
          if (cause.retryAfter) {
            host.progress("Hyper3D is busy; waiting");
            await wait(cause.retryAfter - POLL_MS, host.signal);
            continue;
          }
          if (!cause.network || ++failures >= MAX_POLL_FAILURES) throw cause;
          continue;
        }
        const states = Array.isArray(status.jobs) ? status.jobs.map((job) => job?.status) : [];
        if (!states.length || states.some((state) => !["Waiting", "Generating", "Done", "Failed"].includes(String(state)))) throw new Error(`Hyper3D says ${states.join(", ") || "nothing about the job"}`);
        if (states.includes("Failed")) throw new Error("Hyper3D couldn't make this model.");
        if (states.every((state) => state === "Done")) break;
        host.progress(`Hyper3D is ${states.includes("Generating") ? "making the model" : "queued"}`);
      }

      const listed = await call(host, "download", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ task_uuid: uuid }) });
      const glb = Array.isArray(listed.list) ? listed.list.find((item) => typeof item?.name === "string" && item.name.toLowerCase().endsWith(".glb")) : undefined;
      if (typeof glb?.url !== "string" || !glb.url.startsWith("https://")) throw new Error("Hyper3D finished without a GLB");
      host.progress("Downloading");
      const file = await host.fetch(glb.url, { signal: host.signal });
      if (!file.ok) throw new Error(`Could not download Hyper3D's model (HTTP ${file.status})`);
      await host.save(`rodin-${tier}-${Date.now()}.glb`, await file.arrayBuffer());
      return { text: `Made it with ${title(tier)}:`, data: { model: tier, task: uuid } };
    },
  },
];
