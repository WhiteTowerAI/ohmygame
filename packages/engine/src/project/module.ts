// Projects: a folder with ohmygame.json. `omg init` marks one, `omg new` makes
// a small playable start. The engine owns both; the old app learns of a
// project when a bridged command first needs it.
import { cp, readdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { defineEntry } from "../entry.ts";
import { EngineError } from "../errors.ts";
import { serveFile } from "../files.ts";
import type { EngineModule } from "../module.ts";
import { findProject, PROJECT_FILE, PROJECT_FILE_TEXT } from "./paths.ts";
import { ProjectRegistry } from "./registry.ts";

export { findProject, PROJECT_FILE, PROJECT_FILE_TEXT, projectRoot } from "./paths.ts";

const TEMPLATE = path.join(import.meta.dirname, "template");

export function projectModule(): EngineModule {
  return ({ home, catalog, log, onCall, route }) => {
    const registry = new ProjectRegistry(home);
    // GET /v1/files?root=<project>&path=<file>: files of known projects, for <img> and the like.
    route("files", async (url, response) => {
      const root = url.searchParams.get("root") ?? "";
      const file = url.searchParams.get("path") ?? "";
      const known = (await registry.list()).some((project) => project.root === root && !project.missing);
      if (!known) {
        response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        response.end("Not a known project");
        return;
      }
      await serveFile(root, `/${file.split("/").map(encodeURIComponent).join("/")}`, response);
    });
    const remember = (root: string, force = false) => registry.record(root, { force }).catch((cause: unknown) => log(`projects: ${cause instanceof Error ? cause.message : String(cause)}`));
    // Working in a project with any project command makes it known.
    onCall((entry, cwd) => {
      if (entry.scope !== "project" || !cwd) return;
      void findProject(cwd)
        .then((root) => (root ? remember(root) : undefined))
        .catch(() => {});
    });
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
          if (found) {
            await remember(found, true);
            return { text: `${found} is already a project.`, data: { root: found, created: false } };
          }
          const root = await realpath(cwd);
          await writeFile(path.join(root, PROJECT_FILE), PROJECT_FILE_TEXT, { flag: "wx" });
          await remember(root, true);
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
          await remember(await realpath(root), true);
          return {
            text: `Made ${input.folder}: ${files.join(", ")}.\nNext: cd ${/\s/.test(input.folder) ? JSON.stringify(input.folder) : input.folder} && omg play`,
            data: { root: await realpath(root), files },
          };
        },
      }),
    );
    catalog.register(
      defineEntry({
        name: "project_list",
        command: ["projects"],
        summary: "List the projects made or worked in here, most recent first",
        description: "Projects made with `omg new` or `omg init`, or worked in with a project command, newest use first. A project whose folder was moved or deleted is marked missing; --forget-missing drops those from the list (the folders are not touched).",
        risk: "read",
        scope: "global",
        input: Type.Object({
          forgetMissing: Type.Boolean({ default: false, description: "Drop projects whose folders are gone" }),
        }),
        async run(input) {
          const forgotten = input.forgetMissing ? await registry.forgetMissing() : 0;
          const projects = await registry.list();
          const ago = (iso: string) => {
            const minutes = Math.round((Date.now() - Date.parse(iso)) / 60_000);
            return minutes < 1 ? "just now" : minutes < 60 ? `${minutes} min ago` : minutes < 48 * 60 ? `${Math.round(minutes / 60)} h ago` : `${Math.round(minutes / 1440)} days ago`;
          };
          const lines = projects.map((project) => `${project.name}  ${project.root}  ${project.missing ? "missing" : ago(project.lastUsedAt)}`);
          const notes = [
            ...(forgotten ? [`Forgot ${forgotten} missing project${forgotten === 1 ? "" : "s"}.`] : []),
            ...(registry.unreadable ? [`${path.join(home, "projects.json")} is from another version and was left as it is; this list is not saved.`] : []),
          ];
          const text = projects.length ? [...lines, ...notes].join("\n") : ["No projects yet. `omg new <folder>` makes one; `omg init` makes this folder one.", ...notes].join("\n");
          return { text, data: { projects } };
        },
      }),
    );
    return { stop: async () => {} };
  };
}
