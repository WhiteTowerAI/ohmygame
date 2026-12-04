// Image tools that run on this computer: no provider, no cost.
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { defineEntry } from "../entry.ts";
import { EngineError } from "../errors.ts";
import type { EngineModule } from "../module.ts";
import { projectRoot } from "../project/module.ts";
import { cutout, readPicture, writePicture, type CutoutOptions } from "./cutout.ts";

/** Added to a prompt for a sprite whose background `cutoutFile` then removes. */
export const ON_MAGENTA =
  "Draw it on a plain, flat, solid magenta (#FF00FF) background that fills the whole image, with no shadow, gradient, ground or scenery, and use no magenta in the subject itself.";

export interface CutoutDone {
  file: string;
  background: string;
  removed: number;
  width: number;
  height: number;
  /** Set when the name asked for didn't end in .png. */
  renamed: boolean;
  trimmedOnly?: boolean;
}

/** Removes `source`'s flat background into `target` (always a PNG). */
export async function cutoutFile(source: string, target: string, options: CutoutOptions = {}): Promise<CutoutDone> {
  const renamed = path.extname(target).toLowerCase() !== ".png";
  if (renamed) target = `${target.slice(0, target.length - path.extname(target).length)}.png`;
  const result = cutout(await readPicture(source), options);
  await mkdir(path.dirname(target), { recursive: true });
  await writePicture(target, result.picture);
  return { file: target, background: result.background, removed: result.removed, width: result.picture.width, height: result.picture.height, renamed, ...(result.trimmedOnly ? { trimmedOnly: true } : {}) };
}

/** One line about a cutout, for command output. */
export function describeCutout(done: CutoutDone, cwd: string): string {
  const where = path.relative(cwd, done.file) || path.basename(done.file);
  if (done.trimmedOnly) return `Its edges were already transparent, so it was only cropped: ${where}, ${done.width}×${done.height}${done.renamed ? ", saved as PNG" : ""}.`;
  const share = Math.round(done.removed * 100);
  const lines = [`Removed the ${done.background} background (${share}% of the picture): ${where}, ${done.width}×${done.height}${done.renamed ? ", saved as PNG" : ""}.`];
  if (done.removed < 0.01) lines.push("Almost nothing was removed: the background may not be one flat color. Look at the result.");
  return lines.join("\n");
}

export function imageModule(): EngineModule {
  return ({ catalog }) => {
    catalog.register(
      defineEntry({
        name: "image_cutout",
        command: ["image", "cutout"],
        summary: "Make a picture's flat background transparent, on this computer and for free",
        description:
          "Removes the background of a sprite drawn on one plain color (the color most of the picture's edge has), keeping the same color inside the sprite unless --all. Edge pixels get soft alpha. Writes a PNG; the original stays as it is. For new sprites, `omg gen image --transparent` does this for you.",
        risk: "write",
        scope: "project",
        positional: ["file"],
        input: Type.Object({
          file: Type.String({ minLength: 1, description: "The picture (PNG or JPEG)" }),
          out: Type.Optional(Type.String({ minLength: 1, description: "Where to write the PNG; next to the picture with -cutout added when left out" })),
          tolerance: Type.Integer({ minimum: 1, maximum: 200, default: 40, description: "How far a color may be from the background, per channel, and still go" }),
          all: Type.Boolean({ default: false, description: "Also remove enclosed areas of the background color, such as holes" }),
          trim: Type.Boolean({ default: false, description: "Crop to what is left" }),
          maxSize: Type.Optional(Type.Integer({ minimum: 8, maximum: 8192, description: "Scale down so the longer side is at most this many pixels (game sprites rarely need more than 256)" })),
        }),
        async run(input, context) {
          const cwd = context.cwd ?? process.cwd();
          const root = await projectRoot(cwd);
          const source = path.resolve(cwd, input.file);
          const target = input.out ? path.resolve(cwd, input.out) : path.join(path.dirname(source), `${path.basename(source, path.extname(source))}-cutout.png`);
          if (!target.startsWith(`${root}${path.sep}`)) throw new EngineError("invalid_input", `--out must be inside the project (${root}).`);
          const done = await cutoutFile(source, target, { tolerance: input.tolerance, all: input.all, trim: input.trim, ...(input.maxSize ? { maxSize: input.maxSize } : {}) });
          return { text: describeCutout(done, cwd), data: done, files: [done.file] };
        },
      }),
    );
    return { stop: async () => {} };
  };
}
