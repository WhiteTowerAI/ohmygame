// Volcengine Ark for OhMyGame Next, as the OhMyGame app runs it (seedream-provider.ts, seedance-provider.ts and their
// models): Doubao Seedream pictures in one request, and Seedance videos as a task to poll. Seedance also runs on
// BytePlus ModelArk (Volcengine's international service, its own account and key) as Dreamina Seedance. The engine
// puts the key in for the API; downloads go without it.
const POLL_MS = 5000;
const SERVICES = {
  ark: { api: "https://ark.cn-beijing.volces.com/api/v3", key: "{{secret:apiKey}}", secret: "apiKey", name: "Volcengine Ark" },
  byteplus: { api: "https://ark.ap-southeast.bytepluses.com/api/v3", key: "{{secret:byteplusKey}}", secret: "byteplusKey", name: "BytePlus ModelArk" },
};

const sizes = (...list) => Object.fromEntries(["1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3", "21:9"].map((ratio, index) => [ratio, list[index]]));
const PRO = {
  "1K": sizes("1024x1024", "1152x864", "864x1152", "1424x800", "800x1424", "1248x832", "832x1248", "1568x672"),
  "2K": sizes("2048x2048", "2368x1776", "1776x2368", "2816x1584", "1584x2816", "2496x1664", "1664x2496", "3136x1344"),
};
const STANDARD = {
  "2K": sizes("2048x2048", "2304x1728", "1728x2304", "2848x1600", "1600x2848", "2496x1664", "1664x2496", "3136x1344"),
  "4K": sizes("4096x4096", "4704x3520", "3520x4704", "5504x3040", "3040x5504", "4992x3328", "3328x4992", "6240x2656"),
};
const SEEDREAM = {
  "doubao-seedream-5-0-pro-260628": { title: "Doubao Seedream 5.0 Pro", sizes: PRO, references: 10 },
  "doubao-seedream-5-0-flash-260915": { title: "Doubao Seedream 5.0 Flash", sizes: PRO, references: 10 },
  "doubao-seedream-5-0-260128": { title: "Doubao Seedream 5.0", sizes: STANDARD, references: 14, single: true },
};

const range = (first, last) => Array.from({ length: last - first + 1 }, (_, index) => first + index);
const VIDEO_RATIOS = ["adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"];
const V25 = { resolutions: ["480p", "720p", "1080p"], seconds: range(4, 30), references: 30, frameRatios: ["adaptive"] };
const V20 = { resolutions: ["480p", "720p", "1080p", "4K"], seconds: range(4, 15), references: 9, frameRatios: VIDEO_RATIOS };
const SEEDANCE = {
  "doubao-seedance-2-5-260628": { title: "Doubao Seedance 2.5", service: "ark", ...V25 },
  "doubao-seedance-2-0-260128": { title: "Doubao Seedance 2.0", service: "ark", ...V20 },
  "dreamina-seedance-2-5-260628": { title: "Dreamina Seedance 2.5 (BytePlus)", service: "byteplus", ...V25 },
  "dreamina-seedance-2-0-260128": { title: "Dreamina Seedance 2.0 (BytePlus)", service: "byteplus", ...V20 },
};

const wait = (ms, signal) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), reject(signal.reason ?? new Error("Cancelled"))), { once: true });
  });
const detail = (value) => (typeof value === "string" && value.trim() ? value.trim() : value && typeof value === "object" ? detail(value.message) ?? detail(value.code) : undefined);

async function call(host, service, path, init = {}) {
  const response = await host.fetch(service.api + path, { ...init, headers: { authorization: `Bearer ${service.key}`, ...init.headers }, signal: host.signal });
  const body = await response.json().catch(() => ({}));
  if (response.ok && !body.error) return body;
  if (response.status === 401 || response.status === 403) throw new Error(`${service.name} turned the API key down. Check it with \`omg plugin config volcengine ${service.secret} <value>\`.`);
  if (response.status === 429) throw new Error(`${service.name} is limiting requests; try again in a minute.`);
  throw new Error(`${service.name}: ${detail(body.error) ?? detail(body.message) ?? `HTTP ${response.status}`}`);
}

/** A picture in the project as a data URI. */
async function dataUri(host, file) {
  const type = /\.png$/i.test(file) ? "image/png" : /\.jpe?g$/i.test(file) ? "image/jpeg" : /\.webp$/i.test(file) ? "image/webp" : undefined;
  if (!type) throw new Error(`Volcengine takes PNG, JPEG or WebP pictures, not ${file}`);
  return `data:${type};base64,${Buffer.from(await host.read(file)).toString("base64")}`;
}

const choice = (models) => ({ anyOf: Object.entries(models).map(([id, model]) => ({ const: id, title: model.title })) });

export default [
  {
    name: "image",
    summary: "Make a picture with Doubao Seedream on Volcengine Ark",
    description: "Seedream 5.0 Pro and Flash make 1K or 2K pictures and take up to 10 reference pictures; Seedream 5.0 makes 2K or 4K and takes up to 14. Your Volcengine account pays per picture; see the Ark console's pricing.",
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
        resolution: { enum: ["1K", "2K", "4K"], description: "Pro and Flash: 1K or 2K; Seedream 5.0: 2K or 4K. The smaller when not given" },
        images: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 14, description: "Reference pictures in the project" },
      },
      required: ["prompt"],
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
          ...(images.length ? { image: await Promise.all(images.map((file) => dataUri(host, file))) } : {}),
          size,
          output_format: "png",
          response_format: "b64_json",
          watermark: false,
          ...(model.single ? { sequential_image_generation: "disabled" } : {}),
        }),
      });
      const result = body.data?.[0];
      if (result?.error) throw new Error(`${service.name}: ${detail(result.error) ?? "no picture"}`);
      let bytes;
      if (typeof result?.b64_json === "string" && result.b64_json) bytes = Buffer.from(result.b64_json.replace(/^data:[^,]*,/, ""), "base64");
      else if (typeof result?.url === "string" && result.url.startsWith("https://")) {
        const file = await host.fetch(result.url, { signal: host.signal });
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
        imagesAs: { enum: ["frame", "reference"], default: "frame", description: "frame: the pictures are the first and last frames; reference: the video keeps their look" },
        seconds: { type: "integer", minimum: 4, maximum: 30, description: "4 to 30 (2.0: 4 to 15); 4 when not given" },
        resolution: { enum: ["480p", "720p", "1080p", "4K"], description: "4K only on 2.0; 480p when not given" },
        aspectRatio: { enum: VIDEO_RATIOS, description: "adaptive follows the frames" },
      },
      required: ["prompt"],
    },
    async run(input, host) {
      const id = input.model ?? "doubao-seedance-2-5-260628";
      const model = SEEDANCE[id];
      if (!model) throw new Error(`Seedance has no model ${id}; it has ${Object.keys(SEEDANCE).join(", ")}`);
      const service = SERVICES[model.service];
      const images = input.images ?? [];
      const asReference = (input.imagesAs ?? "frame") === "reference";
      const seconds = input.seconds ?? model.seconds[0];
      if (!model.seconds.includes(seconds)) throw new Error(`${model.title} makes ${model.seconds[0]} to ${model.seconds.at(-1)} seconds`);
      const resolution = input.resolution ?? model.resolutions[0];
      if (!model.resolutions.includes(resolution)) throw new Error(`${model.title} makes ${model.resolutions.join(", ")}`);
      if (!asReference && images.length > 2) throw new Error("As frames, Seedance takes a first and a last picture; use imagesAs reference for more");
      if (images.length > model.references) throw new Error(`${model.title} takes up to ${model.references} reference pictures`);
      const ratios = images.length && !asReference ? model.frameRatios : VIDEO_RATIOS;
      const ratio = input.aspectRatio ?? ratios[0];
      if (!ratios.includes(ratio)) throw new Error(`With frames, ${model.title} takes the frames' shape ("adaptive"), not ${ratio}`);
      const content = [
        { type: "text", text: input.prompt },
        ...(await Promise.all(images.map(async (file, index) => ({ type: "image_url", image_url: { url: await dataUri(host, file) }, role: asReference ? "reference_image" : index === 0 ? "first_frame" : "last_frame" })))),
      ];
      host.progress(`Sending to ${service.name}`);
      const created = await call(host, service, "/contents/generations/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: id, content, resolution: resolution === "4K" ? "4k" : resolution, ratio, duration: seconds, generate_audio: true, watermark: false }),
      });
      if (typeof created.id !== "string" || !created.id) throw new Error(`${service.name} returned no task`);
      let url;
      for (;;) {
        const task = await call(host, service, `/contents/generations/tasks/${encodeURIComponent(created.id)}`);
        const state = String(task.status ?? "").toLowerCase();
        if (state === "succeeded") {
          url = task.content?.video_url;
          break;
        }
        if (["failed", "expired", "cancelled", "canceled"].includes(state)) throw new Error(`${service.name}: ${detail(task.error) ?? `the video ${state}`}`);
        host.progress(`${service.name} is making the video`);
        await wait(POLL_MS, host.signal);
      }
      if (typeof url !== "string" || !url.startsWith("https://")) throw new Error(`${service.name} finished without a video`);
      host.progress("Downloading");
      const file = await host.fetch(url, { signal: host.signal });
      if (!file.ok) throw new Error(`Could not download ${service.name}'s video (HTTP ${file.status})`);
      await host.save(`seedance-${Date.now()}.mp4`, await file.arrayBuffer());
      return { text: `Made it with ${model.title}:`, data: { model: id, task: created.id } };
    },
  },
];
