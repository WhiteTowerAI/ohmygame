// Image tools that run on this computer: no provider, no cost.
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { defineEntry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import type { EngineModule } from "../core/module.ts";
import { projectRoot } from "../project/module.ts";
import { cropPicture, freeName, gridPieces, MAX_PIECES, writePictures } from "./crop.ts";
import { cutout, readPicture, writePicture, type CutoutOptions } from "./cutout.ts";
import { relativePath } from "../core/relative.ts";
import { editSource, pictureFile, saveEdit } from "./edit.ts";
import { eraseRegion, splitLayers } from "./layers.ts";
import { RegionSchema } from "./region.ts";

interface CutoutDone {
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
async function cutoutFile(source: string, target: string, options: CutoutOptions = {}): Promise<CutoutDone> {
  const renamed = path.extname(target).toLowerCase() !== ".png";
  if (renamed) target = `${target.slice(0, target.length - path.extname(target).length)}.png`;
  const result = cutout(await readPicture(source), options);
  await mkdir(path.dirname(target), { recursive: true });
  await writePicture(target, result.picture);
  return { file: target, background: result.background, removed: result.removed, width: result.picture.width, height: result.picture.height, renamed, ...(result.trimmedOnly ? { trimmedOnly: true } : {}) };
}

/** One line about a cutout, for command output. */
function describeCutout(done: CutoutDone, cwd: string): string {
  const where = relativePath(cwd, done.file) || path.basename(done.file);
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
        name: "image_erase",
        command: ["image", "erase"],
        summary: "Remove a selection by filling it from the surrounding colors, locally",
        description: "Interpolates color and transparency from either side of the selection. Best for flat backgrounds and gradients. Writes a new PNG next to the original.",
        risk: "write",
        scope: "project",
        positional: ["file"],
        input: Type.Object({ file: pictureFile, region: RegionSchema }),
        async run(input, context) {
          const cwd = context.cwd ?? process.cwd();
          const { picture, stem, mask } = await editSource(input.file, cwd, input.region);
          return saveEdit(cwd, stem, [{ suffix: "erased", picture: eraseRegion(picture, mask!) }]);
        },
      }),
      defineEntry({
        name: "image_layers",
        command: ["image", "layers"],
        summary: "Split sprites or a selection into aligned foreground and background PNGs",
        description: "Finds separate sprites on a flat or transparent background. With --region, separates the selection as one foreground instead. Returns one full-size PNG per foreground, then the background with the gaps filled locally.",
        risk: "write",
        scope: "project",
        positional: ["file"],
        input: Type.Object({ file: pictureFile, region: Type.Optional(RegionSchema) }),
        async run(input, context) {
          const cwd = context.cwd ?? process.cwd();
          const { picture, stem, mask } = await editSource(input.file, cwd, input.region);
          const layers = splitLayers(picture, mask);
          return saveEdit(cwd, stem, layers.map((layer, index) => ({ suffix: index === layers.length - 1 ? "background" : `layer-${index + 1}`, picture: layer })));
        },
      }),
      defineEntry({
        name: "image_cutout",
        command: ["image", "cutout"],
        summary: "Make a picture's flat background transparent, on this computer and for free",
        description:
          "Removes the background of a sprite drawn on one plain color (the color most of the picture's edge has), keeping the same color inside the sprite unless --all. Edge pixels get soft alpha. Writes a PNG; the original stays as it is.",
        risk: "write",
        scope: "project",
        tool: { media: ["image"], title: { en: "Remove background", "zh-CN": "去除背景" } },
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
      defineEntry({
        name: "image_crop",
        command: ["image", "crop"],
        summary: "Keep part of a picture, as a new PNG beside it",
        description:
          "Crops a PNG or JPEG to the area given in pixels (from its top left corner) and writes the part as a new PNG; the original stays as it is. The canvas's picture viewer crops with it.",
        risk: "write",
        scope: "project",
        positional: ["file"],
        input: Type.Object({
          file: Type.String({ minLength: 1, description: "The picture (PNG or JPEG)" }),
          left: Type.Integer({ minimum: 0, description: "Where the area starts, in pixels from the left" }),
          top: Type.Integer({ minimum: 0, description: "Where the area starts, in pixels from the top" }),
          width: Type.Integer({ minimum: 1, description: "The area's width in pixels" }),
          height: Type.Integer({ minimum: 1, description: "The area's height in pixels" }),
          out: Type.Optional(Type.String({ minLength: 1, description: "Where to write the PNG; next to the picture with -crop added when left out (a number is added when that is taken)" })),
        }),
        async run(input, context) {
          const cwd = context.cwd ?? process.cwd();
          const root = await projectRoot(cwd);
          const source = path.resolve(cwd, input.file);
          const target = input.out ? path.resolve(cwd, input.out) : freeName(path.join(path.dirname(source), `${path.basename(source, path.extname(source))}-crop.png`));
          if (!target.startsWith(`${root}${path.sep}`)) throw new EngineError("invalid_input", `--out must be inside the project (${root}).`);
          const picture = cropPicture(await readPicture(source), input);
          await writePictures([{ file: target, picture }]);
          const where = relativePath(cwd, target) || path.basename(target);
          return { text: `Cropped to ${picture.width}×${picture.height}: ${where}.`, data: { file: target, width: picture.width, height: picture.height }, files: [target] };
        },
      }),
      defineEntry({
        name: "image_grid",
        command: ["image", "grid"],
        summary: "Cut a picture into a grid of pictures, such as a sprite sheet into its frames",
        description: `Cuts a PNG or JPEG into columns × rows equal pieces (at most ${MAX_PIECES}), left to right, then top to bottom, and writes each as a PNG beside it, numbered: <name>-1.png, <name>-2.png… The original stays as it is.`,
        risk: "write",
        scope: "project",
        positional: ["file"],
        input: Type.Object({
          file: Type.String({ minLength: 1, description: "The picture (PNG or JPEG)" }),
          columns: Type.Integer({ minimum: 1, maximum: MAX_PIECES, description: "How many pieces across" }),
          rows: Type.Integer({ minimum: 1, maximum: MAX_PIECES, description: "How many pieces down" }),
        }),
        async run(input, context) {
          const cwd = context.cwd ?? process.cwd();
          const root = await projectRoot(cwd);
          const source = path.resolve(cwd, input.file);
          if (!source.startsWith(`${root}${path.sep}`)) throw new EngineError("invalid_input", `The picture must be inside the project (${root}): the pieces go beside it.`);
          const pieces = gridPieces(await readPicture(source), input.columns, input.rows);
          const stem = path.join(path.dirname(source), path.basename(source, path.extname(source)));
          const taken = new Set<string>();
          const files = pieces.map((picture, index) => {
            const file = freeName(`${stem}-${index + 1}.png`, taken);
            taken.add(file);
            return { file, picture };
          });
          await writePictures(files);
          const first = files[0]!;
          const where = (file: string) => relativePath(cwd, file) || path.basename(file);
          return {
            text: `Cut into ${files.length} pieces of ${first.picture.width}×${first.picture.height}: ${where(first.file)}${files.length > 1 ? ` to ${where(files.at(-1)!.file)}` : ""}.`,
            data: { files: files.map(({ file }) => file), width: first.picture.width, height: first.picture.height },
            files: files.map(({ file }) => file),
          };
        },
      }),
    );
    return { stop: async () => {} };
  };
}
