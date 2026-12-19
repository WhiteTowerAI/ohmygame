// OpenAI image generation for OhMyGame Next: GPT Image through the Images API, as the OhMyGame app sends it.
// With reference pictures it edits (/v1/images/edits), else it generates. The engine adds the key to requests for
// api.openai.com; this code only writes the placeholder.
import { crc32 } from "node:zlib";

const API = "https://api.openai.com/v1/images/";
const KEY = { authorization: "Bearer {{secret:apiKey}}" };

const RATIOS = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"];
// Sizes GPT Image 2 takes for each ratio, by resolution.
const SIZES = {
  "1K": { "1:1": "1024x1024", "2:3": "1024x1536", "3:2": "1536x1024", "3:4": "960x1280", "4:3": "1280x960", "4:5": "1024x1280", "5:4": "1280x1024", "9:16": "864x1536", "16:9": "1536x864", "21:9": "1456x624" },
  "2K": { "1:1": "2048x2048", "2:3": "1344x2016", "3:2": "2016x1344", "3:4": "1536x2048", "4:3": "2048x1536", "4:5": "1600x2000", "5:4": "2000x1600", "9:16": "1152x2048", "16:9": "2048x1152", "21:9": "2016x864" },
  "4K": { "1:1": "2880x2880", "2:3": "2304x3456", "3:2": "3456x2304", "3:4": "2448x3264", "4:3": "3264x2448", "4:5": "2560x3200", "5:4": "3200x2560", "9:16": "2160x3840", "16:9": "3840x2160", "21:9": "3808x1632" },
};
/** The size to ask for. */
const size = (input) => SIZES[input.resolution ?? "1K"][input.aspectRatio ?? "1:1"];

function typeOf(bytes) {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "jpg";
  return "webp";
}

// PNG signature and the length and name of the mandatory first chunk, IHDR.
const PNG_HEADER = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

/** Check alignment before paying for an edit. The provider decodes the pixels. */
function pngSize(bytes, name) {
  const png = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Even with no payload the signature, IHDR, IDAT and IEND take 57 bytes.
  if (png.length < 57 || !png.subarray(0, 16).equals(PNG_HEADER) || png.readUInt32BE(29) !== crc32(png.subarray(12, 29)))
    throw new Error(`${name} must be a PNG for a masked edit`);
  const width = png.readInt32BE(16);
  const height = png.readInt32BE(20);
  if (width <= 0 || height <= 0) throw new Error(`${name} has invalid PNG dimensions`);
  return `${width}x${height}`;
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
        model: { enum: ["gpt-image-2.5-flare", "gpt-image-2.5-sunburst", "gpt-image-2"], default: "gpt-image-2.5-flare", description: "The OhMyGame app's default is gpt-image-2.5-flare" },
        aspectRatio: { enum: RATIOS, description: "Width to height; 1:1 when left out" },
        resolution: { enum: ["1K", "2K", "4K"], description: "1K when left out" },
        quality: { enum: ["auto", "low", "medium", "high", "xhigh", "max"], default: "medium", description: "Detail and cost; medium when left out" },
        images: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 16, description: "Reference pictures in the project" },
        mask: { type: "string", minLength: 1, description: "Path in the project to a PNG under 4 MB with an alpha channel. The first picture in --images must be a PNG of the same dimensions. Transparent areas mark where to redraw." },
      },
      required: ["prompt"],
    },
    examples: [{ input: { prompt: "Paint a red sail", images: ["ship.png"], mask: "sail-mask.png" }, about: "Redraw the transparent part of the mask on the ship" }],
    async run(input, host) {
      if (input.mask && !input.images?.length) throw new Error("--mask requires a PNG in --images");
      const fields = { model: input.model, prompt: input.prompt, size: size(input), quality: input.quality ?? "medium", n: 1 };
      host.progress("OpenAI is drawing");
      let response;
      if (input.images) {
        const form = new FormData();
        for (const [name, value] of Object.entries(fields)) form.set(name, String(value));
        let firstSize;
        for (const [index, file] of input.images.entries()) {
          const bytes = await host.read(file);
          if (input.mask && index === 0) firstSize = pngSize(bytes, "The first picture");
          form.append("image[]", new Blob([bytes], { type: `image/${typeOf(bytes) === "jpg" ? "jpeg" : typeOf(bytes)}` }), `reference-${index + 1}.${typeOf(bytes)}`);
        }
        if (input.mask) {
          const mask = await host.read(input.mask);
          if (mask.length >= 4 * 1024 * 1024) throw new Error("The mask must be under 4 MB");
          if (pngSize(mask, "The mask") !== firstSize) throw new Error(`The mask must match the first picture's dimensions (${firstSize})`);
          // PNG color types 4 and 6 carry an alpha channel (grayscale and RGB respectively).
          if (mask[25] !== 4 && mask[25] !== 6) throw new Error("The mask needs a PNG alpha channel. Make the area to redraw transparent.");
          form.set("mask", new Blob([mask], { type: "image/png" }), "mask.png");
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
