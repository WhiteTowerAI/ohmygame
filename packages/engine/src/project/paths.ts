// Where projects are: a folder with ohmygame.json, found from any folder inside it.
import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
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
