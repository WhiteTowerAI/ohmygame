// MiniMax (Hailuo) video for OhMyGame Next, as the OhMyGame app runs it (minimax-provider.ts, minimax-models.ts): H3
// and H3 Max, from a prompt, a first frame (and a last), or up to nine reference pictures. The international service
// (api.minimax.io) and the China one (api.minimax.cn) are separate accounts with separate keys, so each model comes
// twice. A video is a task: submit, poll until it succeeds or fails, download the MP4. The engine puts the key in for
// the API; the download goes without it.
const POLL_MS = 5000;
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

const wait = (ms, signal) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), reject(signal.reason ?? new Error("Cancelled"))), { once: true });
  });

const detail = (value) => (typeof value === "string" && value.trim() ? value.trim() : value && typeof value === "object" ? detail(value.message) ?? detail(value.code) : undefined);

async function call(host, region, url, init = {}) {
  const response = await host.fetch(url, { ...init, headers: { authorization: `Bearer ${region.key}`, ...init.headers }, signal: host.signal });
  const body = await response.json().catch(() => ({}));
  if (response.ok) return body;
  if (response.status === 401 || response.status === 403) throw new Error(`${region.name} turned the API key down. Check it with \`omg plugin config minimax ${region === REGIONS.china ? "chinaKey" : "apiKey"} <value>\`.`);
  if (response.status === 429) throw new Error(`${region.name} is limiting requests; try again in a minute.`);
  throw new Error(`${region.name}: ${detail(body.error) ?? detail(body.message) ?? `HTTP ${response.status}`}`);
}

/** A picture in the project as the data URI MiniMax takes. */
async function picture(host, file, role) {
  const type = /\.png$/i.test(file) ? "image/png" : /\.jpe?g$/i.test(file) ? "image/jpeg" : /\.webp$/i.test(file) ? "image/webp" : undefined;
  if (!type) throw new Error(`MiniMax takes PNG, JPEG or WebP pictures, not ${file}`);
  const bytes = await host.read(file);
  return { type: "image_url", image_url: { url: `data:${type};base64,${Buffer.from(bytes).toString("base64")}` }, role };
}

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
        imagesAs: { enum: ["frame", "reference"], default: "frame", description: "frame: the pictures are the first and last frames; reference: the video keeps their look" },
        seconds: { type: "integer", minimum: 4, maximum: 15, description: "4 to 15 (H3 Max: 5 to 15); the shortest when not given" },
        resolution: { enum: ["480p", "768p", "2K"], description: "H3: 768p or 2K; H3 Max: 480p or 768p" },
        aspectRatio: { enum: RATIOS, description: "adaptive follows the frames" },
      },
      required: ["prompt"],
    },
    async run(input, host) {
      const name = input.model ?? "MiniMax-H3";
      const model = MODELS[name];
      if (!model) throw new Error(`MiniMax has no model ${name}; it has ${Object.keys(MODELS).join(", ")}`);
      const region = REGIONS[model.region];
      const images = input.images ?? [];
      const asReference = (input.imagesAs ?? "frame") === "reference";
      const seconds = input.seconds ?? model.seconds[0];
      if (!model.seconds.includes(seconds)) throw new Error(`${model.title} makes ${model.seconds[0]} to ${model.seconds.at(-1)} seconds`);
      const resolution = input.resolution ?? model.resolutions[0];
      if (!model.resolutions.includes(resolution)) throw new Error(`${model.title} makes ${model.resolutions.join(" or ")}`);
      if (!asReference && images.length > 2) throw new Error("As frames, MiniMax takes a first and a last picture; use imagesAs reference for more");
      // Frames decide the shape.
      const ratios = images.length && !asReference ? ["adaptive"] : RATIOS;
      const ratio = input.aspectRatio ?? ratios[0];
      if (!ratios.includes(ratio)) throw new Error(`With frames, MiniMax takes the frames' shape ("adaptive"), not ${ratio}`);
      const content = [
        { type: "text", text: input.prompt },
        ...(await Promise.all(images.map((file, index) => picture(host, file, asReference ? "reference_image" : index === 0 ? "first_frame" : "last_frame")))),
      ];
      host.progress(`Sending to ${region.name}`);
      const created = await call(host, region, `${region.api}/v2/video_generation`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: model.id, content, resolution: resolution.toUpperCase(), ratio, duration: seconds }),
      });
      const task = created.task_id;
      if (typeof task !== "string" || !task) throw new Error(`${region.name} returned no task`);
      let url;
      for (;;) {
        const polled = await call(host, region, `${region.api}/v2/query/video_generation/${encodeURIComponent(task)}`);
        const state = String(polled.task?.status ?? "").toLowerCase();
        if (state === "succeeded") {
          url = polled.task.content?.url;
          break;
        }
        if (["failed", "expired", "cancelled", "canceled"].includes(state)) throw new Error(`${region.name}: ${detail(polled.task.error) ?? `the video ${state}`}`);
        host.progress(`${region.name} is making the video`);
        await wait(POLL_MS, host.signal);
      }
      if (typeof url !== "string" || !url.startsWith("https://")) throw new Error(`${region.name} finished without a video`);
      host.progress("Downloading");
      const file = await host.fetch(url, { signal: host.signal });
      if (!file.ok) throw new Error(`Could not download ${region.name}'s video (HTTP ${file.status})`);
      await host.save(`${name.toLowerCase()}-${Date.now()}.mp4`, await file.arrayBuffer());
      return { text: `Made it with ${model.title}:`, data: { model: name, task } };
    },
  },
];
