// Gemini image generation for OhMyGame Next: the Nano Banana models through generateContent, as the OhMyGame app
// sends it (its src/daemon/image-adapters.ts). Reference pictures go in the same message as the prompt. The engine
// adds the key to requests for generativelanguage.googleapis.com; this code only writes the placeholder.
const API = "https://generativelanguage.googleapis.com/v1beta/models/";
const KEY = { "x-goog-api-key": "{{secret:apiKey}}" };

const STANDARD_RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"];
// The very tall and wide ratios are Nano Banana 2, 2.1 and 3's only.
const NARROW_RATIOS = ["1:4", "4:1", "1:8", "8:1"];
const RATIOS = [...STANDARD_RATIOS, ...NARROW_RATIOS];
const RESOLUTIONS = ["1K", "2K", "4K"];
// Gemini 2.5 Flash Image takes no size, and works best with three pictures; the others take up to 14.
const MODELS = {
  "gemini-nano-banana-2.1": { ratios: RATIOS, resolutions: RESOLUTIONS, maxImages: 14 },
  "gemini-nano-banana-3": { ratios: RATIOS, resolutions: RESOLUTIONS, maxImages: 14 },
  "gemini-3.1-flash-image": { ratios: RATIOS, resolutions: RESOLUTIONS, maxImages: 14 },
  "gemini-3.1-flash-lite-image": { ratios: STANDARD_RATIOS, resolutions: RESOLUTIONS, maxImages: 14 },
  "gemini-3-pro-image": { ratios: STANDARD_RATIOS, resolutions: RESOLUTIONS, maxImages: 14 },
  "gemini-2.5-flash-image": { ratios: STANDARD_RATIOS, resolutions: ["1K"], maxImages: 3, sizeless: true },
};

function typeOf(bytes) {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes[0] === 0x47 && bytes[1] === 0x49) return "image/gif";
  return "image/webp";
}
const EXTENSIONS = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

/** Why the model can't take this, if it can't. */
function refusal(input) {
  const spec = MODELS[input.model];
  if (!spec) return undefined;
  if (input.aspectRatio && !spec.ratios.includes(input.aspectRatio)) {
    const supporting = Object.entries(MODELS).filter(([, item]) => item.ratios.includes(input.aspectRatio)).map(([id]) => id);
    const list = supporting.length > 2 ? `${supporting.slice(0, -1).join(", ")} and ${supporting.at(-1)}` : supporting.join(" and ");
    return `${input.model} doesn't take ${input.aspectRatio}; ${list} do`;
  }
  if (input.resolution && !spec.resolutions.includes(input.resolution)) return `${input.model} makes ${spec.resolutions.join(" or ")} pictures only`;
  if ((input.images?.length ?? 0) > spec.maxImages) return `${input.model} takes up to ${spec.maxImages} pictures`;
  return undefined;
}

export default [
  {
    name: "image",
    summary: "Make a picture with Gemini (Nano Banana)",
    description:
      "Reference pictures (--images, up to 14) are edited or drawn from. Your Google AI Studio account pays per picture, more for bigger sizes; see ai.google.dev/gemini-api/docs/pricing.",
    risk: "paid",
    scope: "project",
    provides: "image",
    positional: ["prompt"],
    input: {
      type: "object",
      properties: {
        prompt: { type: "string", minLength: 1, maxLength: 32000, description: "What to draw" },
        model: { enum: Object.keys(MODELS), default: "gemini-nano-banana-2.1", description: "Google's recommendation is gemini-nano-banana-2.1; gemini-3-pro-image for the most careful pictures" },
        aspectRatio: { enum: RATIOS, description: "1:1 when left out, or a reference picture's shape; 1:4, 4:1, 1:8 and 8:1 on gemini-nano-banana-2.1, gemini-nano-banana-3 and gemini-3.1-flash-image only" },
        resolution: { enum: RESOLUTIONS, description: "1K when left out; gemini-2.5-flash-image makes 1K only" },
        images: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 14, description: "Reference pictures in the project" },
      },
      required: ["prompt"],
      allOf: Object.entries(MODELS).map(([id, spec]) => ({
        if: { properties: { model: { const: id } }, required: ["model"] },
        // oxlint-disable-next-line unicorn/no-thenable
        then: {
          properties: {
            aspectRatio: { enum: spec.ratios },
            resolution: { enum: spec.resolutions },
            images: { maxItems: spec.maxImages },
          },
        },
      })),
    },
    async run(input, host) {
      const problem = refusal(input);
      if (problem) throw new Error(problem);
      const pictures = [];
      for (const file of input.images ?? []) {
        const bytes = await host.read(file);
        pictures.push({ inlineData: { mimeType: typeOf(bytes), data: Buffer.from(bytes).toString("base64") } });
      }
      const imageConfig = { ...(input.aspectRatio ? { aspectRatio: input.aspectRatio } : {}), ...(input.resolution && !MODELS[input.model]?.sizeless ? { imageSize: input.resolution } : {}) };
      const body = {
        contents: [{ role: "user", parts: [{ text: input.prompt }, ...pictures] }],
        generationConfig: { responseModalities: ["TEXT", "IMAGE"], ...(Object.keys(imageConfig).length ? { imageConfig } : {}) },
      };
      host.progress("Gemini is drawing");
      const response = await host.fetch(`${API}${input.model}:generateContent`, { method: "POST", headers: { ...KEY, "content-type": "application/json" }, body: JSON.stringify(body), signal: host.signal });
      const answer = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (response.status === 401 || response.status === 403 || answer.error?.status === "PERMISSION_DENIED" || /API key not valid/i.test(answer.error?.message ?? ""))
          throw new Error("Gemini turned the API key down: check it with omg plugin config gemini apiKey");
        if (response.status === 429) throw new Error("Gemini is limiting requests on this key for now; try again in a minute");
        throw new Error(`Gemini HTTP ${response.status}: ${String(answer.error?.message ?? "request failed").slice(0, 500)}`);
      }
      // Thinking models may draw drafts first (parts marked thought); the picture is the last one that isn't.
      const parts = (answer.candidates ?? []).flatMap((candidate) => candidate.content?.parts ?? []);
      const picture = parts.filter((part) => !part.thought && typeof part.inlineData?.data === "string" && part.inlineData.data).at(-1)?.inlineData;
      if (!picture) {
        const reason = answer.promptFeedback?.blockReason ?? answer.candidates?.[0]?.finishReason;
        const said = parts.filter((part) => !part.thought && part.text).map((part) => part.text).join(" ").trim();
        throw new Error(reason && reason !== "STOP" ? `Gemini made no picture (${reason})${said ? `: ${said.slice(0, 300)}` : ""}` : `Gemini returned no picture${said ? `: ${said.slice(0, 300)}` : ""}`);
      }
      const extension = EXTENSIONS[picture.mimeType] ?? "png";
      await host.save(`${input.model}-${Date.now()}.${extension}`, Buffer.from(picture.data, "base64"));
      return { text: `Drew it with Gemini ${input.model}:`, data: { model: input.model, ...imageConfig } };
    },
  },
];
