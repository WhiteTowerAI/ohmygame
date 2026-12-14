// Image tools that run on this computer: no provider, no cost.
import path from "node:path";
import { Type } from "typebox";
import { defineEntry } from "../core/entry.ts";
import type { EngineModule } from "../core/module.ts";
import { projectRoot } from "../project/module.ts";
import { assertProjectOutput, resolveProjectInput } from "../project/paths.ts";
import { cropPicture, freeName, gridPieces, MAX_PIECES, writePictures } from "./crop.ts";
import { readPicture } from "./picture.ts";
import { relativePath } from "../core/relative.ts";

function asPng(target: string): { file: string; renamed: boolean } {
  const ext = path.extname(target);
  const renamed = ext.toLowerCase() !== ".png";
  return { file: renamed ? `${target.slice(0, target.length - ext.length)}.png` : target, renamed };
}

export function imageModule(): EngineModule {
  return ({ catalog }) => {
    catalog.register(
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
          const { full: source, real: sourceReal, base } = await resolveProjectInput(root, cwd, input.file);
          const rawTarget = input.out ? path.resolve(base, input.out) : freeName(path.join(path.dirname(source), `${path.basename(source, path.extname(source))}-crop.png`));
          const { file: target, renamed } = asPng(rawTarget);
          await assertProjectOutput(root, target, input.out ? "--out" : "The output file");
          const picture = cropPicture(await readPicture(sourceReal), input);
          await writePictures([{ file: target, picture }]);
          const where = relativePath(base, target) || path.basename(target);
          return { text: `Cropped to ${picture.width}×${picture.height}: ${where}${renamed ? ", saved as PNG" : ""}.`, data: { file: target, width: picture.width, height: picture.height, ...(renamed ? { renamed: true } : {}) }, files: [target] };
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
          const { full: source, real: sourceReal, base } = await resolveProjectInput(root, cwd, input.file);
          const pieces = gridPieces(await readPicture(sourceReal), input.columns, input.rows);
          const stem = path.join(path.dirname(source), path.basename(source, path.extname(source)));
          const taken = new Set<string>();
          const files = pieces.map((picture, index) => {
            const file = freeName(`${stem}-${index + 1}.png`, taken);
            taken.add(file);
            return { file, picture };
          });
          for (const { file } of files) await assertProjectOutput(root, file, "The output file");
          await writePictures(files);
          const first = files[0]!;
          const where = (file: string) => relativePath(base, file) || path.basename(file);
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
