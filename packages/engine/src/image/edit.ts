// Region tools always create new project files. Unlike a crop, they keep the source coordinate system.
import { realpath, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { type Static, Type } from "typebox";
import { EngineError } from "../core/errors.ts";
import { relativePath } from "../core/relative.ts";
import { projectRoot } from "../project/paths.ts";
import { freeName } from "./crop.ts";
import { encodePng, readPicture, type Picture } from "./cutout.ts";
import { MAX_PIXELS, RegionSchema, regionMask } from "./region.ts";

export const pictureFile = Type.String({ minLength: 1, description: "A PNG or JPEG in this project" });

export async function editSource(file: string, cwd: string, region?: Static<typeof RegionSchema>) {
  const root = await projectRoot(cwd);
  const source = await realpath(path.resolve(cwd, file)).catch(() => {
    throw new EngineError("not_found", `No picture ${file}.`);
  });
  if (!source.startsWith(root + path.sep)) throw new EngineError("invalid_input", "The picture must be inside the project.");
  const picture = await readPicture(source, MAX_PIXELS);
  const stem = path.join(path.dirname(source), path.basename(source, path.extname(source)));
  return { root, stem, picture, mask: region && regionMask(picture, region) };
}

/** Reserve each name when writing, even if another job picked the same one. Remove incomplete sets. */
export async function saveEdit(cwd: string, stem: string, outputs: { suffix: string; picture: Picture }[]) {
  const files: string[] = [];
  try {
    for (const { suffix, picture } of outputs) {
      const file = freeName(`${stem}-${suffix}.png`);
      await writeFile(file, encodePng(picture), { flag: "wx" });
      files.push(file);
    }
  } catch (cause) {
    await Promise.allSettled(files.map((file) => unlink(file)));
    throw cause;
  }
  return { text: `Saved ${files.map((file) => relativePath(cwd, file)).join(", ")}.`, files, data: { files } };
}
