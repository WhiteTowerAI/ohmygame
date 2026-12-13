import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import path from "node:path";
import { Type, type Static } from "typebox";
import type { CallContext } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { writeInside } from "../project/paths.ts";
import { encodePng, readPicture, type Picture } from "./cutout.ts";
import { editSource, pictureFile, saveEdit } from "./edit.ts";
import { MAX_PIXELS, RegionSchema } from "./region.ts";

export const repaintInput = Type.Object({
  file: pictureFile,
  region: RegionSchema,
  prompt: Type.String({ minLength: 1, pattern: "\\S", description: "What to draw in the selection" }),
  model: Type.Optional(Type.String({ minLength: 1, description: "An image model that accepts references, from omg models image" })),
});

type Guide = "native" | "pair" | "overlay";

/** White is the target in a visual guide. The Images API instead repaints transparent pixels. */
function guidePicture(picture: Picture, mask: Uint8Array, guide: Guide): Picture {
  const data = new Uint8Array(picture.data.length);
  if (guide === "overlay") data.set(picture.data);
  for (let p = 0; p < mask.length; p++) {
    const i = p * 4;
    if (guide === "native") data[i + 3] = 255 - mask[p]!;
    else if (guide === "pair") {
      data.fill(mask[p]!, i, i + 3);
      data[i + 3] = 255;
    } else if (mask[p]) {
      data[i] = (data[i]! + 255) / 2;
      data[i + 1] = data[i + 1]! / 2;
      data[i + 2] = (data[i + 2]! + 255) / 2;
      data[i + 3] = 255;
    }
  }
  return { ...picture, data };
}

/** Providers can change dimensions and ignore the mask. Only copy selected pixels, even for a native edit. */
export function applyRepaint(source: Picture, mask: Uint8Array, drawn: Picture): Picture {
  const { width, height } = source;
  const data = source.data.slice();
  for (let y = 0; y < height; y++) {
    const row = Math.floor(((y + 0.5) * drawn.height) / height) * drawn.width;
    for (let x = 0; x < width; x++) {
      const at = y * width + x;
      if (!mask[at]) continue;
      const from = (row + Math.floor(((x + 0.5) * drawn.width) / width)) * 4;
      for (let channel = 0; channel < 4; channel++) data[at * 4 + channel] = drawn.data[from + channel]!;
    }
  }
  return { width, height, data };
}

const guides = {
  pair: "The first image is the original. The second is a mask. Edit only the area shown in white on the mask.",
  overlay: "Edit only the area highlighted in magenta. Replace the highlight entirely with the requested content.",
  native: "Edit only the masked area.",
};

/** The temporary references are project-relative so a plugin can read them with host.read. */
export async function repaint(
  value: Static<typeof repaintInput>,
  context: CallContext,
  guide: Guide,
  draw: (prompt: string, images: string[], mask: string | undefined, root: string) => Promise<string | undefined>,
) {
  const cwd = context.cwd ?? process.cwd();
  const { root, picture, mask, stem } = await editSource(value.file, cwd, value.region);
  const temporary: string[] = [];
  async function reference(image: Picture) {
    const name = `.ohmygame/repaint-${randomUUID()}.png`;
    temporary.push(await writeInside(root, name, encodePng(image)));
    return name;
  }
  try {
    const guideFile = await reference(guidePicture(picture, mask!, guide));
    const original = guide === "overlay" ? guideFile : await reference(picture);
    const prompt = `${guides[guide]} Return the full image at the same framing and scale.\n${value.prompt}`;
    context.signal.throwIfAborted();
    const result = await draw(prompt, guide === "pair" ? [original, guideFile] : [original], guide === "native" ? guideFile : undefined, root);
    if (!result) throw new EngineError("failed", "The model returned no picture. Check the provider before starting another run.");
    context.signal.throwIfAborted();
    try {
      const drawn = await readPicture(path.resolve(root, result), MAX_PIXELS);
      return await saveEdit(cwd, stem, [{ suffix: "repainted", picture: applyRepaint(picture, mask!, drawn) }]);
    } catch (cause) {
      throw new EngineError("failed", `The model finished, but the selection couldn't be applied. Its output is at ${result}. ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  } finally {
    await Promise.allSettled(temporary.map((file) => unlink(file)));
  }
}
