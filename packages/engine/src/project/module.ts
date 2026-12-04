// Projects: a folder with ohmygame.json. `omg init` marks one, `omg new` makes
// a small playable start. The engine owns both; the old app learns of a
// project when a bridged command first needs it.
import { existsSync } from "node:fs";
import { cp, readdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { defineEntry } from "../entry.ts";
import { EngineError } from "../errors.ts";
import type { EngineModule } from "../module.ts";

export const PROJECT_FILE = "ohmygame.json";
/** What `init` writes. The old app reads the same file and calls a web game "general". */
export const PROJECT_FILE_TEXT = `${JSON.stringify({ type: "general" }, null, 2)}\n`;
const TEMPLATE = path.join(import.meta.dirname, "template");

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

export function projectModule(): EngineModule {
  return ({ catalog }) => {
    catalog.register(
      defineEntry({
        name: "project_init",
        command: ["init"],
        summary: "Make this folder an OhMyGame project",
        description: `Writes ${PROJECT_FILE} here, so project commands such as \`omg gen image\` and \`omg play\` work in this folder and the ones inside it. Nothing changes when this folder or one above it is already a project.`,
        risk: "write",
        scope: "global",
        input: Type.Object({}),
        async run(_input, context) {
          const cwd = context.cwd ?? process.cwd();
          const found = await findProject(cwd);
          if (found) return { text: `${found} is already a project.`, data: { root: found, created: false } };
          const root = await realpath(cwd);
          await writeFile(path.join(root, PROJECT_FILE), PROJECT_FILE_TEXT, { flag: "wx" });
          return { text: `Made ${path.basename(root)} a project.`, data: { root, created: true } };
        },
      }),
    );
    catalog.register(
      defineEntry({
        name: "project_new",
        command: ["new"],
        summary: "Make a new web game project to start from",
        description: `Makes the folder with a small playable web game (index.html, game.js, ${PROJECT_FILE}): a player moved with the arrow keys or WASD, a score, and the window.__OHMYGAME_PLAYTEST__ hook \`omg play\` reads. Replace it with the real game. The folder must not exist yet, or be empty.`,
        risk: "write",
        scope: "global",
        positional: ["folder"],
        input: Type.Object({
          folder: Type.String({ minLength: 1, description: "The folder to make, relative to here" }),
        }),
        async run(input, context) {
          const root = path.resolve(context.cwd ?? process.cwd(), input.folder);
          const present = await readdir(root).catch((cause: NodeJS.ErrnoException) => {
            if (cause.code === "ENOENT") return [];
            throw new EngineError("invalid_input", `${input.folder} is not a folder.`);
          });
          if (present.some((name) => name !== ".DS_Store")) throw new EngineError("conflict", `${input.folder} already has files in it; use \`omg init\` there to make it a project as it is.`);
          await cp(TEMPLATE, root, { recursive: true });
          await writeFile(path.join(root, PROJECT_FILE), PROJECT_FILE_TEXT);
          const files = (await readdir(root)).filter((name) => name !== ".DS_Store").sort();
          return {
            text: `Made ${input.folder}: ${files.join(", ")}.\nNext: cd ${/\s/.test(input.folder) ? JSON.stringify(input.folder) : input.folder} && omg play`,
            data: { root: await realpath(root), files },
          };
        },
      }),
    );
    return { stop: async () => {} };
  };
}
