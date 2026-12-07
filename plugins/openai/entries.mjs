// OpenAI image generation for OhMyGame Next: GPT Image through the Images API, as the OhMyGame app sends it.
// With reference pictures it edits (/v1/images/edits), else it generates. The engine adds the key to requests for
// api.openai.com; this code only writes the placeholder.
const API = "https://api.openai.com/v1/images/";
const KEY = { authorization: "Bearer {{secret:apiKey}}" };

const RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"];
// Sizes GPT Image 2 takes for each ratio, by resolution.
const SIZES = {
  "1K": { "1:1": "1024x1024", "2:3": "1024x1536", "3:2": "1536x1024", "3:4": "960x1280", "4:3": "1280x960", "4:5": "1024x1280", "5:4": "1280x1024", "9:16": "864x1536", "16:9": "1536x864", "21:9": "1456x624" },
  "2K": { "1:1": "2048x2048", "2:3": "1344x2016", "3:2": "2016x1344", "3:4": "1536x2048", "4:3": "2048x1536", "4:5": "1600x2000", "5:4": "2000x1600", "9:16": "1152x2048", "16:9": "2048x1152", "21:9": "2016x864" },
  "4K": { "1:1": "2880x2880", "2:3": "2304x3456", "3:2": "3456x2304", "3:4": "2448x3264", "4:3": "3264x2448", "4:5": "2560x3200", "5:4": "3200x2560", "9:16": "2160x3840", "16:9": "3840x2160", "21:9": "3808x1632" },
};
// GPT Image 1 has three sizes.
const SIZES_1 = { "1:1": "1024x1024", "2:3": "1024x1536", "3:2": "1536x1024" };

/** The size to ask for, or why there is none. */
function size(input) {
  const ratio = input.aspectRatio ?? "1:1";
  if (input.model === "gpt-image-1") {
    if (input.resolution && input.resolution !== "1K") throw new Error("gpt-image-1 makes 1K pictures only");
    if (!SIZES_1[ratio]) throw new Error(`gpt-image-1 takes ${Object.keys(SIZES_1).join(", ")}`);
    return SIZES_1[ratio];
  }
  return SIZES[input.resolution ?? "1K"][ratio];
}

function typeOf(bytes) {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "jpg";
  return "webp";
}

export default [
  {
    name: "image",
    summary: "Make a picture with OpenAI's GPT Image",
    description: "Reference pictures (--images) make it an edit of them. Your OpenAI API account pays per picture, more for bigger sizes; see openai.com/api/pricing.",
    risk: "paid",
    scope: "project",
    provides: "image",
    positional: ["prompt"],
    input: {
      type: "object",
      properties: {
        prompt: { type: "string", minLength: 1, maxLength: 32000, description: "What to draw" },
        model: { enum: ["gpt-image-2.5-flare", "gpt-image-2", "gpt-image-1"], default: "gpt-image-2.5-flare", description: "The OhMyGame app's default is gpt-image-2.5-flare" },
        aspectRatio: { enum: RATIOS, description: "gpt-image-1 takes 1:1, 2:3 and 3:2" },
        resolution: { enum: ["1K", "2K", "4K"], description: "1K when left out; gpt-image-1 makes 1K only" },
        images: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 16, description: "Reference pictures in the project" },
      },
      required: ["prompt"],
    },
    async run(input, host) {
      const fields = { model: input.model, prompt: input.prompt, size: size(input), quality: "medium", n: 1 };
      host.progress("OpenAI is drawing");
      let response;
      if (input.images) {
        const form = new FormData();
        for (const [name, value] of Object.entries(fields)) form.set(name, String(value));
        for (const [index, file] of input.images.entries()) {
          const bytes = await host.read(file);
          form.append("image[]", new Blob([bytes], { type: `image/${typeOf(bytes) === "jpg" ? "jpeg" : typeOf(bytes)}` }), `reference-${index + 1}.${typeOf(bytes)}`);
        }
        response = await host.fetch(`${API}edits`, { method: "POST", headers: KEY, body: form, signal: host.signal });
      } else {
        response = await host.fetch(`${API}generations`, { method: "POST", headers: { ...KEY, "content-type": "application/json" }, body: JSON.stringify(fields), signal: host.signal });
      }
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (response.status === 401) throw new Error("OpenAI turned the API key down: check it with omg plugin config openai apiKey");
        if (body.error?.code === "moderation_blocked") throw new Error("OpenAI's safety check refused this prompt");
        throw new Error(`OpenAI HTTP ${response.status}: ${String(body.error?.message ?? "request failed").slice(0, 500)}`);
      }
      const encoded = body.data?.[0]?.b64_json;
      if (typeof encoded !== "string" || !encoded) throw new Error("OpenAI returned no picture");
      const bytes = Buffer.from(encoded, "base64");
      await host.save(`${input.model}-${Date.now()}.${typeOf(bytes)}`, bytes);
      return { text: `Drew it with OpenAI ${input.model}:`, data: { model: input.model, size: fields.size } };
    },
  },
];
