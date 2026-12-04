// Where projects are: a folder with ohmygame.json, found from any folder inside it.
import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { EngineError } from "../errors.ts";

export const PROJECT_FILE = "ohmygame.json";
/** What `init` writes. The old app reads the same file and calls a web game "general". */
export const PROJECT_FILE_TEXT = `${JSON.stringify({ type: "general" }, null, 2)}\n`;

/** The nearest folder from `cwd` up with ohmygame.json, if any. */
export async function findProject(cwd: string): Promise<string | undefined> {
  const start = await realpath(cwd).catch(() => {
    throw new EngineError("invalid_input", `No such folder: ${cwd}`);
  });
  for (let folder = start; ; folder = path.dirname(folder)) {
    if (existsSync(path.join(folder, PROJECT_FILE))) return folder;
    if (path.dirname(folder) === folder) return undefined;
  }
}

/** The project folder for `cwd`: the nearest folder with ohmygame.json, else `cwd` itself. */
export async function projectRoot(cwd: string): Promise<string> {
  return (await findProject(cwd)) ?? (await realpath(cwd));
}

/** Pictures a project's cover can be. */
export const COVER_IMAGE = /\.(png|jpe?g|webp|gif)$/i;

/**
 * The picture ohmygame.json names as the project's cover (`"cover": "art/title.png"`), as a full path, when it's
 * there: a cover pointing outside the project or at a file since deleted counts as none.
 */
export async function chosenCover(root: string): Promise<string | undefined> {
  const text = await readFile(path.join(root, PROJECT_FILE), "utf8").catch(() => undefined);
  let cover: unknown;
  try {
    cover = text === undefined ? undefined : (JSON.parse(text) as { cover?: unknown }).cover;
  } catch {
    return undefined;
  }
  if (typeof cover !== "string" || !COVER_IMAGE.test(cover)) return undefined;
  const file = path.resolve(root, cover);
  return file.startsWith(`${root}${path.sep}`) && existsSync(file) ? file : undefined;
}
