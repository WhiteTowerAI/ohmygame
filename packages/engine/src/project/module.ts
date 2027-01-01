// Projects: a folder with ohmygame.json. `omg init` marks one, `omg new` makes
// a small playable start. The engine owns both; the old app learns of a
// project when a bridged command first needs it.
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PROJECT_SYMBOLS, PROJECT_TONES, projectSymbol, type ProjectChangedEvent, type ProjectRenamedEvent, UNTITLED_PROJECT } from "@omg/protocol";
import { Type } from "typebox";
import { type CallContext, defineEntry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { fileContentType, isSafeMedia, serveFile, streamFile } from "../core/files.ts";
import { cleanUserPath, expandTilde, isInsidePath, isWithinPath, nameProblem, samePath, shellPath, userHome } from "../core/relative.ts";
import { keyedLock } from "../core/stored.ts";
import { readShareState, sameShareBinding, shareBindingKey } from "../share/module.ts";
import { checkpointObject } from "../chat/checkpoints.ts";
import type { EngineModule } from "../core/module.ts";
import { listProjectDir, MAX_FILES, projectAssets, projectFiles } from "./contents.ts";
import { ProjectWatch } from "./watch.ts";
import { fileEntries, hasRenameConflict, insideProjectFile } from "./edit.ts";
import { gitEntries, gitIgnored } from "./git.ts";
import { UPLOADS } from "../core/server.ts";
import { createArchiveTempDir, DAY_MS, exportProject, exportProjects, forgetUploads, sanitizeExportName, SHARE_STATE_FILE, startFrom, streamTempArchive } from "./archive.ts";
import { copyExample, coverOf, DEFAULT_EXAMPLES_URL, exampleCatalog, settleExample } from "./examples.ts";
import { changeSettings, chosenCover, chosenDesign, chosenIcon, chosenPlugin, chosenSkill, chosenSymbol, chosenTitle, COVER_IMAGE, existingDirectory, findProject, findProjectFrom, isSandboxProject, MAX_PROJECT_TITLE, normalizeProjectTitle, PROJECT_FILE, PROJECT_FILE_TEXT, projectFileText, projectPluginsFrom, projectRoot, readProjectSettings } from "./paths.ts";
import { PLUGIN_NAME, wordsIn } from "../plugins/manifest.ts";
import { knownPluginNames } from "../chat/agents.ts";
import { PLUGIN_PROJECT_NOTES, PLUGIN_SKILL_DIR, pluginSkillFiles } from "../plugins/plugin-skill.ts";
import { ensurePluginSandbox } from "../plugins/lab.ts";
import { scaffold } from "../plugins/scaffold.ts";
import { listSkills, SKILL_NAME, SKILL_NAME_MAX } from "../skills/library.ts";
import { SKILL_STUDIO_NOTES } from "../skills/authoring-skill.ts";
import { initSkillStudioBase } from "../skills/module.ts";
import { scaffoldSkillFiles } from "../skills/scaffold.ts";
import { latestCanvasCover, latestShot, ProjectRegistry } from "./registry.ts";
import { ensurePlayable } from "./web.ts";
import { formatBytes, gameContents, writeZip } from "../share/pack.ts";
import { allTemplates, copyTemplate, DEFAULT_GITIGNORE, DEFAULT_TEMPLATE, type Template } from "./templates.ts";
import { openProgram, trashFolder } from "../core/process.ts";

export { changeSettings, findProject, PROJECT_FILE, PROJECT_FILE_TEXT, projectRoot, projectSetting } from "./paths.ts";

/**
 * The kinds of project Home starts (the web UI's cards): what each puts in the folder. A kind does its work once,
 * here: the project doesn't remember it, and the project page follows what is in the folder. Notes for agents go
 * in AGENTS.md.
 */
export const STARTS: Record<string, { summary: string; template?: string; notes?: string; plugin?: true; skill?: true }> = {
  web: { summary: "a small playable web game to replace", template: DEFAULT_TEMPLATE },
  general: {
    summary: "a game whose engine isn't chosen yet",
    notes: "This project starts without a chosen engine. Follow the person's engine or platform preference; if the choice is still open, suggest a fitting option and explain the trade-offs (web games run in OhMyGame's preview and share as a link). Start once the choice is clear or delegated.",
  },
  assets: {
    summary: "assets made on the canvas, without a game",
    notes: "This project is an asset workspace (images, sprites, video, audio, and 3D models) using OhMyGame's generation and canvas tools. Don't build a game here unless asked.",
  },
  plugin: {
    summary: "an OhMyGame plugin to make, in plugin/",
    notes: PLUGIN_PROJECT_NOTES,
    plugin: true,
  },
  skill: {
    summary: "a Skill Studio workspace to author and test Agent Skills, in skills/",
    notes: SKILL_STUDIO_NOTES,
    skill: true,
  },
};

/** The folder of a plugin project's plugin, inside the project. */
const PLUGIN_FOLDER = "plugin";

/** Files by path, each under `folder`. */
const prefixed = (files: Record<string, string>, folder: string) => Object.fromEntries(Object.entries(files).map(([file, text]) => [path.join(folder, file), text]));

async function writeNotes(root: string, notes: string | undefined): Promise<void> {
  if (!notes) return;
  await writeFile(path.join(root, "AGENTS.md"), `# This project\n\n${notes}\n`);
}

/**
 * Renames a project's folder. On Windows a program that just stopped (its agent, its preview's watcher) lets go of the
 * folder a moment later, and until then the rename is refused: it is tried again for a few seconds.
 */
async function renameFolder(from: string, to: string): Promise<void> {
  for (let tries = 0; ; tries++) {
    try {
      return await rename(from, to);
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code ?? "";
      if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(code)) throw cause;
      // Still refused: most often a terminal (cmd, Git Bash, VS Code's) whose working folder is in it.
      if (tries >= 30) throw new EngineError("conflict", `Windows won't rename ${path.basename(from)} while a program has it open, most often a terminal that is in the folder: leave it (cd ..) or close that program, then rename again.`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

/** Refuses moving sensitive, container, or non-project folders to the OS Trash. */
async function assertSafeToTrash(root: string, home: string, projectsFolder: string | undefined, knownRoots: readonly string[]): Promise<void> {
  const info = await stat(root).catch(() => undefined);
  if (!info?.isDirectory()) throw new EngineError("invalid_input", `${root} is not a folder.`);
  if (!existsSync(path.join(root, PROJECT_FILE))) {
    throw new EngineError("invalid_input", `${root} does not contain ${PROJECT_FILE}, so it was not moved to the trash.`);
  }
  const realRoot = await realpath(root).catch(() => path.resolve(root));
  if (path.parse(realRoot).root === realRoot) {
    throw new EngineError("invalid_input", `Refusing to move filesystem root ${realRoot} to the trash.`);
  }
  const currentHome = userHome();
  const protectedTargets = [
    currentHome,
    os.homedir(),
    home,
    path.join(home, "plugin-projects"),
    path.join(home, "skill-projects"),
    ...(projectsFolder ? [expandTilde(projectsFolder)] : []),
  ];
  for (const target of protectedTargets) {
    if (!target) continue;
    const resolved = await realpath(target).catch(() => path.resolve(target));
    if (isWithinPath(realRoot, resolved)) {
      throw new EngineError("invalid_input", `Refusing to move ${realRoot} to the trash because it is or contains a protected folder.`);
    }
  }
  for (const other of knownRoots) {
    const otherReal = await realpath(other).catch(() => path.resolve(other));
    if (isInsidePath(realRoot, otherReal)) {
      throw new EngineError("invalid_input", `Refusing to move ${realRoot} to the trash because it contains another project (${otherReal}).`);
    }
  }
}

export interface ProjectModuleOptions {
  /** Overrides OS Trash for tests so test folders never land in the user's real Trash. */
  trash?: (folder: string) => Promise<void>;
}

export function projectModule(options: ProjectModuleOptions = {}): EngineModule {
  const moveToTrash = options.trash ?? trashFolder;
  return ({ home, catalog, config, log, onCall, onRelease, route, releaseProject, projectMoved, publish, plugins }) => {
    const registry = ProjectRegistry.for(home);
    const stopRegistry = registry.onChange((event) => publish("projects.changed", event));
    const examplesSource = () => config.get("examples.url").value ?? DEFAULT_EXAMPLES_URL;
    const watching = new ProjectWatch((data: ProjectChangedEvent) => publish("project.changed", data), log);
    onRelease((root) => {
      watching.forget(root);
      return undefined;
    });
    // Uploads a page left behind (a dialog closed before starting the project); swept periodically during long runs.
    const sweepUploads = () => void forgetUploads(path.join(home, UPLOADS), DAY_MS).catch(() => {});
    sweepUploads();
    const uploadSweep = setInterval(sweepUploads, 6 * 60 * 60_000);
    uploadSweep.unref();
    // GET /v1/example-cover?id=<example>: the covers the new-project dialog shows.
    route("example-cover", async (url, response) => {
      const cover = coverOf(url.searchParams.get("id") ?? "", examplesSource());
      const bytes = cover ? await readFile(cover).catch(() => undefined) : undefined;
      if (!bytes) {
        response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        response.end("No such example");
        return;
      }
      response.writeHead(200, { "content-type": "image/webp", "cache-control": "no-cache" });
      response.end(bytes);
    });
    // GET /v1/files?root=<project>&path=<file>[&checkpoint=<id>&side=before|after]: files of known projects, for <img>
    // and the like; with checkpoint+side, the safe media object kept for a turn's diff; with for=plugin, as a plugin's
    // page reads them (no chat pictures or checkpoints).
    route("files", async (url, response, request) => {
      const headOnly = request?.method === "HEAD";
      const notFound = (message: string, noStore = false) => {
        const body = Buffer.from(message);
        response.writeHead(404, {
          "content-type": "text/plain; charset=utf-8",
          "content-length": body.length,
          ...(noStore ? { "cache-control": "no-store" } : {}),
        });
        response.end(headOnly ? undefined : body);
      };
      const root = url.searchParams.get("root") ?? "";
      const file = url.searchParams.get("path") ?? "";
      const knownProject = root ? (await registry.has(root)) && existsSync(path.join(root, PROJECT_FILE)) : false;
      let knownSandbox = false;
      let servedRoot = root;
      if (!knownProject && root && path.basename(root) === "sandbox") {
        const realSandbox = await realpath(root).catch(() => undefined);
        if (realSandbox && path.basename(realSandbox) === "sandbox" && existsSync(path.join(realSandbox, PROJECT_FILE))) {
          const sandboxSettings = await readProjectSettings(realSandbox);
          const parent = path.dirname(realSandbox);
          if (isSandboxProject(sandboxSettings) && (await registry.has(parent)) && ((await chosenPlugin(parent)) || (await chosenSkill(parent)))) {
            knownSandbox = true;
            servedRoot = realSandbox;
          }
        }
      }
      if (!knownProject && !knownSandbox) return notFound("Not a known project");
      const checkpoint = url.searchParams.get("checkpoint");
      if (checkpoint !== null) {
        const side = url.searchParams.get("side");
        if (knownSandbox || url.searchParams.get("for") === "plugin" || !isSafeMedia(file) || (side !== "before" && side !== "after")) {
          return notFound("Not found", true);
        }
        const kept = await checkpointObject(servedRoot, checkpoint, file, side);
        if (!kept) return notFound("Not found", true);
        await streamFile(kept.file, kept.size, fileContentType(file), response, request, {
          "cache-control": "private, immutable",
          "x-content-type-options": "nosniff",
        });
        return;
      }
      const version = url.searchParams.get("v");
      const query = version ? `?v=${encodeURIComponent(version)}` : "";
      await serveFile(servedRoot, `/${file.split("/").map(encodeURIComponent).join("/")}${query}`, response, {
        chatPictures: !knownSandbox && url.searchParams.get("for") !== "plugin",
        cacheable: true,
        headers: { "content-security-policy": "default-src 'none'; sandbox", "x-content-type-options": "nosniff" },
        request,
      });
    });
    /** The game's files as `omg share publish` sends them (built first under the shared per-project build lock), packed at `out`. */
    const exportWeb = async (root: string, out: string, context: CallContext) => {
      const built = await ensurePlayable(home, catalog, root, context, { rebuild: true, plugins: plugins.snapshot() });
      const contents = await gameContents(root, built?.web);
      if (contents.source === "unbuilt") throw new EngineError("failed", `${contents.build} finished without an index.html in dist/, build/ or out/.`);
      const { bytes } = await writeZip(contents.folder, contents.files, out, { maxBytes: Number.MAX_SAFE_INTEGER, purpose: "exporting", signal: context.signal });
      return { files: contents.files.length, bytes };
    };
    const EXPORT_TICKET_TTL_MS = 60_000;
    const MAX_EXPORT_TICKETS = 16;
    interface PendingExport {
      folder: string;
      file: string;
      name: string;
      timer: NodeJS.Timeout;
    }
    const exportTickets = new Map<string, PendingExport>();
    const lockDestination = keyedLock();
    const lockShareBinding = keyedLock();
    const dropExportTicket = (ticket: string) => {
      const pending = exportTickets.get(ticket);
      if (!pending) return;
      exportTickets.delete(ticket);
      clearTimeout(pending.timer);
      void rm(pending.folder, { recursive: true, force: true }).catch(() => {});
    };
    const registerExportTicket = (staged: { folder: string; file: string; name: string }): string => {
      if (exportTickets.size >= MAX_EXPORT_TICKETS) {
        const oldest = exportTickets.keys().next().value;
        if (oldest) dropExportTicket(oldest);
      }
      const ticket = randomBytes(24).toString("base64url");
      const timer = setTimeout(() => dropExportTicket(ticket), EXPORT_TICKET_TTL_MS);
      timer.unref();
      exportTickets.set(ticket, { folder: staged.folder, file: staged.file, name: staged.name, timer });
      return ticket;
    };
    const packExportTo = async (
      roots: readonly string[],
      out: string,
      choice: { web: boolean; chats: boolean; gameOnly: boolean },
      context: CallContext,
    ): Promise<{ name: string; files: number; bytes: number }> => {
      if (roots.length === 1) {
        const root = roots[0]!;
        const { files, bytes } = choice.web
          ? await exportWeb(root, out, context)
          : await exportProject(root, out, { chats: choice.chats, gameOnly: choice.gameOnly }, context.signal);
        const title = await chosenTitle(root);
        const base = sanitizeExportName(title && title !== UNTITLED_PROJECT ? title : path.basename(root));
        return { name: `${base}${choice.web ? "-web" : ""}.zip`, files, bytes };
      }
      const targets = await Promise.all(
        roots.map(async (root) => {
          const title = await chosenTitle(root);
          return { root, ...(title && title !== UNTITLED_PROJECT ? { folderName: title } : {}) };
        }),
      );
      const { files, bytes } = await exportProjects(targets, out, { chats: choice.chats, gameOnly: choice.gameOnly }, context.signal);
      return { name: `ohmygame-projects-${roots.length}.zip`, files, bytes };
    };
    const stageExport = async (
      roots: readonly string[],
      choice: { web: boolean; chats: boolean; gameOnly: boolean },
      context: CallContext,
    ): Promise<{ folder: string; file: string; name: string; files: number; bytes: number }> => {
      const folder = await createArchiveTempDir(home, "export-");
      try {
        const file = path.join(folder, "project.zip");
        const packed = await packExportTo(roots, file, choice, context);
        return { folder, file, ...packed };
      } catch (cause) {
        await rm(folder, { recursive: true, force: true }).catch(() => {});
        throw cause;
      }
    };
    const partitionRoots = async (rawRoots: readonly string[]) => {
      const seen = new Set<string>();
      const valid: string[] = [];
      const failed: string[] = [];
      for (const root of rawRoots) {
        if (!root || seen.has(root)) continue;
        seen.add(root);
        if ((await registry.has(root)) && existsSync(path.join(root, PROJECT_FILE))) valid.push(root);
        else failed.push(root);
      }
      return { valid, failed };
    };
    // GET /v1/project-export?ticket=<id> or ?root=<project>[&root=<project>...][&chats=1|&game=1|&web=1]
    route("project-export", async (url, response) => {
      const ticket = url.searchParams.get("ticket");
      if (ticket !== null) {
        const pending = exportTickets.get(ticket);
        if (!pending) {
          response.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
          response.end("Export expired or not found");
          return;
        }
        exportTickets.delete(ticket);
        clearTimeout(pending.timer);
        await streamTempArchive(response, pending.file, pending.folder, pending.name);
        return;
      }
      const rawRoots = url.searchParams.getAll("root").filter(Boolean);
      const { valid, failed } = await partitionRoots(rawRoots);
      if (!valid.length || failed.length) {
        response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        response.end("Not a known project");
        return;
      }
      // web=1: the game as it goes online, to host anywhere (Publish › Export web build).
      const web = url.searchParams.get("web") === "1";
      const chats = url.searchParams.get("chats") === "1";
      const gameOnly = url.searchParams.get("game") === "1";
      if (web && valid.length > 1) throw new EngineError("invalid_input", "Web build export supports one project at a time.");
      if (chats && gameOnly) throw new EngineError("invalid_input", "Choose either chats or game-only, not both.");
      const cancel = new AbortController();
      const timeout = setTimeout(() => cancel.abort(), 10 * 60_000);
      timeout.unref();
      const onClose = () => {
        if (!response.writableEnded) cancel.abort();
      };
      response.once("close", onClose);
      let staged: { folder: string; file: string; name: string };
      try {
        staged = await stageExport(valid, { web, chats, gameOnly }, { home, signal: cancel.signal, progress: () => {} });
      } finally {
        clearTimeout(timeout);
        response.off("close", onClose);
      }
      await streamTempArchive(response, staged.file, staged.folder, staged.name);
    });
    const remember = (root: string, force = false) => registry.record(root, { force }).catch((cause: unknown) => log(`projects: ${cause instanceof Error ? cause.message : String(cause)}`));
    // Working in a project with any project command makes it known. Stopping waits for these, so none writes after.
    const noting = new Set<Promise<unknown>>();
    onCall((entry, cwd) => {
      if (entry.scope !== "project" || !cwd || entry.name === "project_rename") return;
      const note = findProject(cwd)
        .then((root) => (root ? remember(root) : undefined))
        .catch(() => {})
        .finally(() => noting.delete(note));
      noting.add(note);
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
          const real = await existingDirectory(context.cwd ?? process.cwd());
          if (path.parse(real).root === real) {
            throw new EngineError("invalid_input", `Refusing to initialize filesystem root ${real} as a project.`);
          }
          const found = findProjectFrom(real);
          if (found) {
            if (isSandboxProject(await readProjectSettings(found))) {
              throw new EngineError("invalid_input", `${found} is an internal Skill Studio sandbox and cannot be opened as a project.`);
            }
            await remember(found, true);
            return { text: `${found} is already a project.`, data: { root: found, created: false } };
          }
          await writeFile(path.join(real, PROJECT_FILE), PROJECT_FILE_TEXT, { flag: "wx" });
          await remember(real, true);
          return { text: `Made ${path.basename(real)} a project.`, data: { root: real, created: true } };
        },
      }),
    );
    catalog.register(
      defineEntry({
        name: "project_new",
        command: ["new"],
        summary: "Make a new web game project to start from",
        description: `Makes the folder with a small playable web game from a template (index.html, game.js, ${PROJECT_FILE}): a player moved with the arrow keys, WASD or by holding a finger on the screen, a score, and the window.__OHMYGAME_PLAYTEST__ hook \`omg play\` reads. Replace it with the real game. Templates: canvas (Canvas 2D, no library; the default), phaser (Phaser 4) and three (three.js), with the library copied into vendor/ so no network or build step is needed; plugins add theirs as <plugin>/<template>. \`omg templates\` lists them all. --from <zip or folder> starts from a game instead: an \`omg export\` ZIP, the old app's, any zipped game folder (one folder at the top is taken as the game) or a folder, copied without node_modules, .git, .env files or the running state of the computer it came from (duplicating a project already registered on this computer also leaves out its share link and chat history, while importing an external folder or \`omg export --chats\` ZIP preserves chats). --kind general or assets makes a project with no game yet, and notes for agents in AGENTS.md. The folder must not exist yet, or be empty.`,
        risk: "write",
        scope: "global",
        positional: ["folder"],
        input: Type.Object({
          folder: Type.Optional(Type.String({ minLength: 1, description: "The folder to make, relative to here, or ~/... (optional for --kind plugin or --kind skill)" })),
          template: Type.Optional(Type.String({ minLength: 1, description: `What template to start from (may pair with --kind web; mutually exclusive with --example, --from, and other --kind values); \`omg templates\` lists them. Default ${DEFAULT_TEMPLATE}` })),
          example: Type.Optional(Type.String({ minLength: 1, description: "Start from a finished example game instead (`omg examples` lists them); downloaded the first time" })),
          from: Type.Optional(Type.String({ minLength: 1, description: "Start from a game's .zip or folder instead, such as one `omg export` made" })),
          kind: Type.Optional(Type.Union(Object.keys(STARTS).map((name) => Type.Literal(name)), { description: `What kind of project: ${Object.entries(STARTS).map(([name, start]) => `${name} (${start.summary})`).join(", ")}. Default web (mutually exclusive with --example and --from; only web may pair with --template)` })),
          autoName: Type.Boolean({ default: false, description: `Pick the next free numbered folder (my-game-2) and seed ${PROJECT_FILE} with the default "${UNTITLED_PROJECT}" title` }),
        }),
        async run(input, context) {
          const start = input.kind ? STARTS[input.kind] : undefined;
          // Template-backed kinds (STARTS.web) share the template start mode with --template, while remaining mutually exclusive with --example and --from.
          const templateStart = input.template || (start?.template ? input.kind : undefined);
          const nonTemplateStart = start && !start.template ? input.kind : undefined;
          if ([input.example, input.from, templateStart, nonTemplateStart].filter(Boolean).length > 1) {
            throw new EngineError("invalid_input", "Start from a template, an example, --from or --kind, only one.");
          }
          const availableExamples = input.example ? exampleCatalog(examplesSource()).examples : [];
          const example = input.example ? availableExamples.find((candidate) => candidate.id === input.example) : undefined;
          if (input.example && !example) {
            throw new EngineError("invalid_input", `There is no example ${input.example}; there are ${availableExamples.map((candidate) => candidate.id).join(", ")}.`, { next: "omg examples" });
          }
          let template: Template | undefined;
          if (!example && !input.from && !nonTemplateStart) {
            const templates = await allTemplates(home, plugins.snapshot());
            const name = input.template ?? start?.template ?? DEFAULT_TEMPLATE;
            template = templates.find((candidate) => candidate.name === name);
            if (!template) {
              throw new EngineError("invalid_input", `There is no template ${name}; there are ${templates.map((candidate) => candidate.name).join(", ")}.`, { next: "omg templates" });
            }
          }
          const defaultStudioFolder = start?.plugin
            ? path.join(home, "plugin-projects", "plugin")
            : start?.skill
              ? path.join(home, "skill-projects", "skill")
              : undefined;
          const rawFolder = (input.folder ? cleanUserPath(input.folder, context.cwd) : "") || defaultStudioFolder;
          if (!rawFolder) throw new EngineError("invalid_input", "Name the folder to make: omg new <folder>");
          const folder = expandTilde(rawFolder);
          const asked = path.resolve(context.cwd ?? process.cwd(), folder);
          if (path.parse(asked).root === asked) {
            throw new EngineError("invalid_input", `Refusing to create a project at filesystem root ${asked}.`);
          }
          let badPart: string | undefined;
          let badProblem: string | undefined;
          for (let cursor = asked; cursor && cursor !== path.dirname(cursor); cursor = path.dirname(cursor)) {
            if ((await stat(cursor).catch(() => undefined))?.isDirectory()) break;
            const part = path.basename(cursor);
            const issue = nameProblem(part);
            if (issue) {
              badPart = part;
              badProblem = issue;
            }
          }
          if (badProblem) throw new EngineError("invalid_input", `${badPart} can't be a folder's name; ${badProblem}.`);
          // Lock on the unnumbered stem so auto-named (`game` -> `game-2`) and explicit (`game-2`) requests serialize cleanly.
          const lockBase = asked.replace(/-\d+$/, "");
          const lockKey = process.platform === "win32" ? lockBase.toLowerCase() : lockBase;
          return lockDestination(lockKey, async () => {
            const hasFilesIn = (dir: string) =>
              readdir(dir).then(
                (present) => present.some((name) => name !== ".DS_Store"),
                (cause: NodeJS.ErrnoException) => {
                  if (cause.code === "ENOENT") return false;
                  if (cause.code === "ENOTDIR") throw new EngineError("invalid_input", `${rawFolder} is not a folder.`);
                  throw new EngineError("invalid_input", `Can't read ${rawFolder}: ${cause.message}`);
                },
              );
            // A name for now takes the next free number, as the app's new projects do (my-game, my-game-2, ...).
            // For auto-placed plugin projects, claim the folder atomically via mkdir so concurrent requests don't collide.
            let root = asked;
            if (!input.folder && defaultStudioFolder) {
              await mkdir(path.dirname(asked), { recursive: true });
              const base = asked.replace(/-\d+$/, "");
              for (let number = 1; ; number++) {
                const candidate = number === 1 ? asked : `${base}-${number}`;
                try {
                  await mkdir(candidate);
                  root = candidate;
                  break;
                } catch (cause) {
                  if ((cause as NodeJS.ErrnoException).code === "EEXIST") continue;
                  throw cause;
                }
              }
            } else if (input.autoName) for (let number = 2; await hasFilesIn(root); number++) root = `${asked.replace(/-\d+$/, "")}-${number}`;
            else if (await hasFilesIn(root)) throw new EngineError("conflict", `${rawFolder} already has files in it; use \`omg init\` there to make it a project as it is.`);
            // Claim destination under `lockDestination`: newly created folders are owned exclusively and deleted on rollback,
            // while pre-existing empty folders only remove paths recorded in `written` so unrelated user files stay intact.
            const claimDestination = async (): Promise<{ created: boolean }> => {
              await mkdir(path.dirname(root), { recursive: true });
              try {
                await mkdir(root);
                return { created: true };
              } catch (cause) {
                if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
                if (await hasFilesIn(root)) {
                  throw new EngineError("conflict", `${rawFolder} already has files in it; use \`omg init\` there to make it a project as it is.`);
                }
                return { created: false };
              }
            };
            // Only remove files recorded in `written` and prune empty directories with non-recursive `rmdir`
            // (including `root` when created by this call) so files created concurrently outside the engine stay intact.
            const rollbackDestination = async (claim: { created: boolean }, written: readonly string[]) => {
              for (let index = written.length - 1; index >= 0; index--) {
                const rel = written[index]!;
                const full = path.join(root, ...rel.split("/"));
                await rm(full, { force: true }).catch(() => {});
                for (let parent = path.dirname(full); parent !== root && isInsidePath(root, parent); parent = path.dirname(parent)) {
                  await rmdir(parent).catch(() => {});
                }
              }
              if (claim.created) {
                await rmdir(root).catch(() => {});
              }
            };
            // What the messages call it: the folder as asked, or with the number it took.
            const shown = root === asked ? rawFolder : path.join(path.dirname(rawFolder), path.basename(root));
            // Two commands, not joined with `&&`, which Windows PowerShell 5.1 can't read.
            const next = `Next: cd ${shellPath(shown)}, then omg play`;
            if (input.from) {
              const source = path.resolve(context.cwd ?? process.cwd(), expandTilde(cleanUserPath(input.from, context.cwd)));
              const realSource = await realpath(source).catch(() => source);
              const uploadsDir = path.join(home, UPLOADS);
              const realUploads = await realpath(uploadsDir).catch(() => uploadsDir);
              // Keep `.ohmygame/share.json` and `.ohmygame/chats/` when importing an external folder or archive so a
              // previously published or migrated game stays intact, while omitting both when duplicating a project
              // already registered on this machine (preventing shared publish links, cloned native agent sessions, and duplicate chat IDs).
              const duplicatingRegistered = await registry.has(realSource);
              let claim: { created: boolean } | undefined;
              const written: string[] = [];
              try {
                if ((await stat(realSource).catch(() => undefined))?.isDirectory() && isSandboxProject(await readProjectSettings(realSource))) {
                  throw new EngineError("invalid_input", `${realSource} is an internal Studio sandbox and cannot be imported as a project.`);
                }
                claim = await claimDestination();
                let copied = await startFrom(source, root, context.progress, home, context.signal, {
                  includeShare: !duplicatingRegistered,
                  includeChats: !duplicatingRegistered,
                  written,
                });
                if (isSandboxProject(await readProjectSettings(root))) {
                  throw new EngineError("invalid_input", `${path.basename(source)} is an internal Studio sandbox and cannot be imported as a project.`);
                }
                const importedShare = await readShareState(root);
                const finalizeImport = async () => {
                  if (importedShare) {
                    const existing = await registry.records();
                    for (const project of existing) {
                      if (!existsSync(path.join(project.root, PROJECT_FILE))) continue;
                      const existingShare = await readShareState(project.root);
                      if (existingShare && sameShareBinding(importedShare, existingShare)) {
                        const sharePath = path.join(root, ...SHARE_STATE_FILE.split("/"));
                        await rm(sharePath, { force: true });
                        copied = copied.filter((file) => !samePath(path.join(root, ...file.split("/")), sharePath));
                        break;
                      }
                    }
                  }
                  // Check the actual filesystem so case-insensitive FS preserves `OhMyGame.json` while case-sensitive FS still gets `ohmygame.json`.
                  const made = !existsSync(path.join(root, PROJECT_FILE));
                  if (made) {
                    await writeFile(path.join(root, PROJECT_FILE), PROJECT_FILE_TEXT, { flag: "wx" });
                    written.push(PROJECT_FILE);
                  }
                  const playable = existsSync(path.join(root, "index.html")) || existsSync(path.join(root, "package.json")) || !made;
                  const realRoot = await realpath(root);
                  await remember(realRoot, true);
                  return { made, playable, realRoot };
                };
                const { made, playable, realRoot } = importedShare
                  ? await lockShareBinding(shareBindingKey(importedShare), finalizeImport)
                  : await finalizeImport();
                const notes = [
                  `Made ${shown} from ${path.basename(source)}: ${copied.length} file${copied.length === 1 ? "" : "s"}${made ? `, and ${PROJECT_FILE}` : ""}.`,
                  ...(playable ? [next] : ["It has no index.html at the top, so there is nothing to play yet.", `Next: cd ${shellPath(shown)}`]),
                ];
                return { text: notes.join("\n"), data: { root: realRoot, from: source, files: copied.length } };
              } catch (cause) {
                if (claim) await rollbackDestination(claim, written);
                throw cause;
              } finally {
                // A page's upload (PUT /v1/uploads) is used once.
                if (samePath(path.dirname(realSource), realUploads)) await rm(realSource, { force: true });
              }
            }
            if (example) {
              let claim: { created: boolean } | undefined;
              const written: string[] = [];
              try {
                claim = await claimDestination();
                await copyExample(home, examplesSource(), example, root, context.progress, undefined, written);
              } catch (cause) {
                if (claim) await rollbackDestination(claim, written);
                throw cause;
              }
              const examplePlugins = projectPluginsFrom({ plugins: example.plugins });
              if (!(await stat(path.join(root, PROJECT_FILE)).catch(() => undefined))) {
                await writeFile(path.join(root, PROJECT_FILE), projectFileText({ title: example.name, ...(examplePlugins.length ? { plugins: examplePlugins } : {}) }));
              } else if (example.name || examplePlugins.length) {
                await changeSettings(root, (settings) => {
                  if (example.name && !settings.title) settings.title = example.name;
                  if (examplePlugins.length && (settings.plugins === undefined || Array.isArray(settings.plugins))) {
                    settings.plugins = [...new Set([...projectPluginsFrom(settings), ...examplePlugins])];
                  }
                }).catch(() => {});
              }
              await settleExample(example, root);
              const files = (await readdir(root)).filter((name) => name !== ".DS_Store").sort();
              await remember(await realpath(root), true);
              return { text: `Made ${shown} from the example ${example.name}: ${files.join(", ")}.\n${next}`, data: { root: await realpath(root), example: example.id, files } };
            }
            if (start && !start.template) {
              await mkdir(root, { recursive: true });
              if (start.skill) {
                await initSkillStudioBase(root);
                const autoPlaced = !input.folder && Boolean(defaultStudioFolder);
                const word = path.basename(root).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").replace(/^[0-9-]+/, "");
                const takenSkills = new Set(listSkills(home, undefined, plugins.snapshot()).map((each) => each.name));
                const validSkillSlug = (candidate: string) => SKILL_NAME.test(candidate) && candidate.length <= SKILL_NAME_MAX && candidate !== "ohmygame" && candidate !== "skill";
                const baseSlug = !autoPlaced && validSkillSlug(word) ? word : "my-skill";
                let skillName = baseSlug;
                for (let number = 2; takenSkills.has(skillName); number++) skillName = `${baseSlug.slice(0, 56)}-${number}`;
                const skillFiles = scaffoldSkillFiles(skillName);
                for (const [file, text] of Object.entries(prefixed(skillFiles, path.join("skills", skillName)))) {
                  await mkdir(path.dirname(path.join(root, file)), { recursive: true });
                  await writeFile(path.join(root, file), text);
                }
              } else {
                await writeFile(path.join(root, PROJECT_FILE), start.plugin ? projectFileText({ plugin: PLUGIN_FOLDER }) : projectFileText(input.autoName ? { title: UNTITLED_PROJECT } : {}));
                await writeFile(path.join(root, ".gitignore"), start.plugin ? `${DEFAULT_GITIGNORE}sandbox/.ohmygame/\n` : DEFAULT_GITIGNORE);
                await writeNotes(root, start.notes);
                if (start.plugin) {
                  // Named after an explicit folder when that can be a plugin slug; auto-placed plugin projects take a unique my-plugin(-N) placeholder that the agent renames for what it does.
                  const autoPlaced = !input.folder && Boolean(defaultStudioFolder);
                  const word = path.basename(root).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").replace(/^[0-9-]+/, "");
                  const takenCommands = new Set(catalog.document().entries.map((entry) => entry.command[0]));
                  const takenPlugins = knownPluginNames(home, plugins.snapshot());
                  const validSlug = (candidate: string) => PLUGIN_NAME.test(candidate) && candidate.length <= 40 && candidate !== "plugin";
                  const freeSlug = (candidate: string) => validSlug(candidate) && !takenCommands.has(candidate) && !takenPlugins.has(candidate);
                  const baseSlug = !autoPlaced && validSlug(word) ? word : "my-plugin";
                  let name = baseSlug;
                  for (let number = 2; !freeSlug(name); number++) name = `${baseSlug.slice(0, 36)}-${number}`;
                  for (const [file, text] of Object.entries({ ...prefixed(scaffold(name, { page: true, skill: false }), PLUGIN_FOLDER), ...prefixed(pluginSkillFiles(), PLUGIN_SKILL_DIR) })) {
                    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
                    await writeFile(path.join(root, file), text);
                  }
                  await ensurePluginSandbox(root);
                }
              }
              const files = (await readdir(root)).filter((name) => name !== ".DS_Store").sort();
              const realRoot = await realpath(root);
              await remember(realRoot, true);
              if (start.plugin) {
                // Link in Studio-only mode so preview and commands work inside this Plugin Studio without leaking into global Installed, sidebar, or game projects.
                const dev = catalog.get("plugin_dev");
                if (dev) await dev.run({ folder: path.join(realRoot, PLUGIN_FOLDER), studio: true }, { ...context, cwd: realRoot }).catch((cause: unknown) => log(`plugin dev ${realRoot}: ${cause instanceof Error ? cause.message : String(cause)}`));
              }
              return { text: `Made ${shown}, ${start.summary}: ${files.join(", ")}.`, data: { root: realRoot, kind: input.kind, files } };
            }
            await copyTemplate(template!, root);
            // Named after its folder: the title is what a shared game is called.
            const page = path.join(root, "index.html");
            const escaped = path.basename(root).replace(/[&<>]/g, (char) => `&#${char.charCodeAt(0)};`);
            const html = await readFile(page, "utf8").catch(() => undefined);
            if (html !== undefined) await writeFile(page, html.replace("<title>New game</title>", `<title>${escaped}</title>`));
            await writeFile(path.join(root, PROJECT_FILE), projectFileText({ ...(template?.plugin ? { plugins: [template.plugin] } : {}), ...(input.autoName ? { title: UNTITLED_PROJECT } : {}) }));
            const files = (await readdir(root)).filter((name) => name !== ".DS_Store").sort();
            await remember(await realpath(root), true);
            return {
              text: `Made ${shown} from the ${wordsIn(template!.title)} template: ${files.join(", ")}.\n${next}`,
              data: { root: await realpath(root), template: template!.name, files },
            };
          });
        },
      }),
    );
    catalog.register(
      defineEntry({
        name: "project_export",
        command: ["export"],
        summary: "Pack one or more projects into a ZIP, to move them or give them to someone",
        description: `Writes the project's files (or several known projects' when --roots is given) into a new .zip (not replacing one): the game, ${PROJECT_FILE}, the canvas and the generated media, without the chats (--chats adds them, for another computer of the person's own), node_modules, .git, .env files, a build the game's build script makes again, or what only this computer needs (running jobs, playtests, the share link, checkpoints). --game-only leaves out all of OhMyGame's files (.ohmygame/ and ${PROJECT_FILE}). With --ticket, stages the archive and returns a short-lived one-time ticket for GET /v1/project-export?ticket=<id>. \`omg new <folder> --from <zip>\` starts a project from it, here or on another computer.`,
        risk: "write",
        scope: "project",
        positional: ["file"],
        input: Type.Object({
          file: Type.Optional(Type.String({ minLength: 1, description: "The .zip to write; <project>.zip (with --web, <project>-web.zip) next to the project by default" })),
          roots: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: "Known project folders to pack into one archive" })),
          ticket: Type.Boolean({ default: false, description: "Stage the archive and return a one-time GET /v1/project-export?ticket= download ticket" }),
          web: Type.Boolean({ default: false, description: "Only the game as it goes online with `omg share publish` (its build, for a game that builds), to host on any web server" }),
          chats: Type.Boolean({ default: false, description: "Also the project's chats: for moving it to another computer of your own, not for giving it to someone" }),
          gameOnly: Type.Boolean({ default: false, description: "Only the game's own files, without the canvas, media records, chats or ohmygame.json" }),
        }),
        async run(input, context) {
          if (input.chats && input.gameOnly) throw new EngineError("invalid_input", "--game-only leaves the chats out; give one of --chats and --game-only.");
          if (input.ticket && input.file) throw new EngineError("invalid_input", "Give either a file path or --ticket, not both.");
          let targets: string[];
          let failed: string[] = [];
          if (input.roots) {
            const partitioned = await partitionRoots(input.roots);
            targets = partitioned.valid;
            failed = partitioned.failed;
            if (!targets.length) throw new EngineError("not_found", "Not a known project");
          } else {
            targets = [await projectRoot(context.cwd ?? process.cwd())];
          }
          if (input.web && targets.length > 1) throw new EngineError("invalid_input", "Web build export supports one project at a time.");
          const choice = { web: input.web, chats: input.chats, gameOnly: input.gameOnly };
          if (input.ticket) {
            context.progress(targets.length === 1 ? `Packing ${path.basename(targets[0]!)}` : `Packing ${targets.length} projects`);
            const staged = await stageExport(targets, choice, context);
            if (context.signal.aborted) {
              await rm(staged.folder, { recursive: true, force: true }).catch(() => {});
              throw new EngineError("cancelled", "Cancelled.");
            }
            const ticket = registerExportTicket(staged);
            return {
              text: `Prepared ${staged.name} (${formatBytes(staged.bytes)}) for ${targets.length} project${targets.length === 1 ? "" : "s"}.`,
              data: { ticket, name: staged.name, bytes: staged.bytes, exported: targets, failed },
            };
          }
          const only = targets.length === 1 ? targets[0]! : undefined;
          const named = input.file
            ? expandTilde(input.file)
            : only
              ? path.join(path.dirname(only), `${path.basename(only)}${input.web ? "-web" : ""}.zip`)
              : `ohmygame-projects-${targets.length}.zip`;
          const out = path.resolve(context.cwd ?? process.cwd(), named.toLowerCase().endsWith(".zip") ? named : `${named}.zip`);
          context.progress(only ? `Packing ${path.basename(only)}` : `Packing ${targets.length} projects`);
          const { files, bytes } = await packExportTo(targets, out, choice, context).catch((cause: NodeJS.ErrnoException) => {
            if (cause.code === "EEXIST") throw new EngineError("conflict", `${out} is already there; give another name.`);
            throw cause;
          });
          if (only && !input.roots) {
            if (input.web) {
              return { text: `Wrote ${out}: the game's ${files} file${files === 1 ? "" : "s"}, ${formatBytes(bytes)}. Unzipped on any web server, its index.html plays it.`, data: { root: only, file: out, files, bytes, web: true }, files: [out] };
            }
            const left = input.gameOnly ? " Only the game: no canvas, media records, chats or ohmygame.json." : input.chats ? "" : " The chats aren't in it (--chats adds them).";
            return { text: `Wrote ${out}: ${files} file${files === 1 ? "" : "s"}, ${formatBytes(bytes)}.${left} \`omg new <folder> --from ${shellPath(path.basename(out))}\` starts a project from it.`, data: { root: only, file: out, files, bytes }, files: [out] };
          }
          return {
            text: `Wrote ${out}: ${targets.length} project${targets.length === 1 ? "" : "s"}, ${files} file${files === 1 ? "" : "s"}, ${formatBytes(bytes)}.`,
            data: { file: out, files, bytes, exported: targets, failed, ...(only ? { root: only } : {}), ...(input.web ? { web: true } : {}) },
            files: [out],
          };
        },
      }),
    );
    catalog.register(
      defineEntry({
        name: "project_examples",
        command: ["examples"],
        summary: "List the example games `omg new --example` can start from",
        description: `Finished games from ${exampleCatalog().source.repository}: each one's name (for \`omg new <folder> --example <name>\`), title and what it is. Their files are downloaded the first time one is used and checked against their SHA-256.`,
        risk: "read",
        scope: "global",
        input: Type.Object({}),
        async run() {
          const examples = exampleCatalog(examplesSource()).examples;
          if (!examples.length) return { text: "This engine came without examples.", data: { examples } };
          const width = Math.max(...examples.map((example) => example.id.length));
          return { text: examples.map((example) => `${example.id.padEnd(width)}  ${example.name}  ${example.description}`).join("\n"), data: { examples } };
        },
      }),
    );
    catalog.register(
      defineEntry({
        name: "project_templates",
        command: ["templates"],
        summary: "List what `omg new` can start a project from",
        description: "Each template's name (for `omg new <folder> --template <name>`), title and what it is: the engine's, each a small playable game with its library in the project, then installed plugins' (`<plugin>/<template>`).",
        risk: "read",
        scope: "global",
        input: Type.Object({}),
        async run() {
          const templates = (await allTemplates(home, plugins.snapshot())).map(({ name, title, description, plugin, icon }) => ({ name, title, description, ...(plugin ? { plugin } : {}), ...(icon ? { icon } : {}), default: name === DEFAULT_TEMPLATE }));
          const width = Math.max(...templates.map((template) => template.name.length));
          return { text: templates.map((template) => `${template.name.padEnd(width)}  ${wordsIn(template.title)}${template.default ? " (default)" : ""}  ${wordsIn(template.description)}`).join("\n"), data: { templates } };
        },
      }),
    );
    catalog.register(
      defineEntry({
        name: "project_list",
        command: ["project", "list"],
        summary: "List the projects made or worked in here, most recent first",
        description: "Projects made with `omg new` or `omg init`, or worked in with a project command, newest use first. A project whose folder was moved or deleted is marked missing; --forget-missing drops those from the list (the folders are not touched).",
        risk: "read",
        scope: "global",
        input: Type.Object({
          forgetMissing: Type.Boolean({ default: false, description: "Drop projects whose folders are gone" }),
          all: Type.Boolean({ default: false, description: "Include plugin and Skill Studio projects alongside game projects" }),
          plugins: Type.Boolean({ default: false, description: "Only list plugin projects" }),
          skills: Type.Boolean({ default: false, description: "Only list Skill Studio projects" }),
        }),
        async run(input) {
          const forgotten = input.forgetMissing ? await registry.forgetMissing() : 0;
          const every = await registry.list();
          const projects = input.plugins
            ? every.filter((project) => project.kind === "plugin")
            : input.skills
              ? every.filter((project) => project.kind === "skill")
              : input.all
                ? every
                : every.filter((project) => project.kind === "game");
          const ago = (iso: string) => {
            const minutes = Math.round((Date.now() - Date.parse(iso)) / 60_000);
            return minutes < 1 ? "just now" : minutes < 60 ? `${minutes} min ago` : minutes < 48 * 60 ? `${Math.round(minutes / 60)} h ago` : `${Math.round(minutes / 1440)} days ago`;
          };
          const lines = projects.map((project) => `${project.title ?? project.name}  ${project.root}  ${project.missing ? "missing" : ago(project.lastUsedAt)}`);
          const notes = [
            ...(forgotten ? [`Forgot ${forgotten} missing project${forgotten === 1 ? "" : "s"}.`] : []),
            ...(registry.unreadable ? [`${path.join(home, "projects.json")} is from another version and was left as it is; this list is not saved.`] : []),
          ];
          const text = projects.length ? [...lines, ...notes].join("\n") : ["No projects yet. `omg new <folder>` makes one; `omg init` makes this folder one.", ...notes].join("\n");
          return { text, data: { projects } };
        },
      }),
    );
    catalog.register(
      defineEntry({
        name: "project_title",
        command: ["project", "title"],
        summary: "Show or set this project's display title",
        description: `Sets \`title\` in ${PROJECT_FILE} without moving the project's folder, stopping its preview, or interrupting running agents. --clear removes \`title\` so the folder name is shown instead. With neither, shows the current title.`,
        risk: "write",
        scope: "project",
        positional: ["title"],
        input: Type.Object({
          title: Type.Optional(Type.String({ minLength: 1, description: `Display title (at most ${MAX_PROJECT_TITLE} characters)` })),
          clear: Type.Boolean({ default: false, description: "Clear the custom title and fall back to the folder name" }),
        }),
        async run(input, context) {
          const root = await projectRoot(context.cwd ?? process.cwd());
          if (input.title !== undefined && input.clear) throw new EngineError("invalid_input", "Give a title or --clear, not both.");
          if (input.clear) {
            await changeSettings(root, (settings) => {
              delete settings.title;
            });
            publish("project.changed", { project: root, files: [PROJECT_FILE] } satisfies ProjectChangedEvent);
            return { text: `Cleared title; showing folder name ${path.basename(root)}.`, data: { root, title: null } };
          }
          if (input.title === undefined) {
            const current = await chosenTitle(root);
            return { text: current ? `Title: ${current}` : `No custom title set (showing ${path.basename(root)}).`, data: { root, title: current ?? null } };
          }
          const title = normalizeProjectTitle(input.title);
          if (!title) throw new EngineError("invalid_input", `Title must be 1–${MAX_PROJECT_TITLE} printable characters.`);
          await changeSettings(root, (settings) => {
            settings.title = title;
          });
          publish("project.changed", { project: root, files: [PROJECT_FILE] } satisfies ProjectChangedEvent);
          return { text: `Title set to ${title}.`, data: { root, title } };
        },
      }),
      defineEntry({
        name: "project_design",
        command: ["project", "design"],
        summary: "Read or set the project's main design document",
        description: `Names a Markdown/document file in the project (for example docs/design.md) as the game's main design document, written as \`design\` in ${PROJECT_FILE}. Agents are told its path whenever it is set or changed. --clear unsets it. Without arguments, reports the current main design document.`,
        risk: "write",
        scope: "project",
        positional: ["path"],
        input: Type.Object({
          path: Type.Optional(Type.String({ minLength: 1, description: "A document file inside the project, such as docs/design.md" })),
          clear: Type.Boolean({ default: false, description: "Unset the main design document" }),
        }),
        async run(input, context) {
          const root = await projectRoot(context.cwd ?? process.cwd());
          if (input.path !== undefined && input.clear) throw new EngineError("invalid_input", "Give a file path or --clear, not both.");
          if (input.clear) {
            await changeSettings(root, (settings) => {
              delete settings.design;
            });
            publish("project.changed", { project: root, files: [PROJECT_FILE] } satisfies ProjectChangedEvent);
            return { text: "Cleared main design document.", data: { root, design: null } };
          }
          if (input.path === undefined) {
            const current = await chosenDesign(root);
            return { text: current ? `Main design document: ${current}` : "No main design document set.", data: { root, design: current ?? null } };
          }
          const { full, relative } = await insideProjectFile(root, input.path, false);
          const info = await lstat(full).catch(() => undefined);
          if (!info || info.isDirectory() || info.isSymbolicLink()) throw new EngineError("not_found", `There is no file ${relative} in the project.`);
          await changeSettings(root, (settings) => {
            settings.design = relative;
          });
          publish("project.changed", { project: root, files: [PROJECT_FILE] } satisfies ProjectChangedEvent);
          return { text: `Main design document set to ${relative}.`, data: { root, design: relative } };
        },
      }),
      defineEntry({
        name: "project_rename",
        command: ["project", "rename"],
        summary: "Rename this project's folder",
        description:
          "Renames the folder in place (same parent folder) and keeps it on the projects list; its chats, canvas, media and share link go with it. A running preview stops, and idle agents in its chats are closed; it can't be renamed while an agent is working in it. The game's own title isn't changed.",
        risk: "write",
        scope: "project",
        positional: ["name"],
        input: Type.Object({ name: Type.String({ minLength: 1, description: "The folder's new name, without slashes" }) }),
        async run(input, context) {
          const root = await projectRoot(context.cwd ?? process.cwd());
          const name = input.name.trim();
          const problem = nameProblem(name);
          if (problem) throw new EngineError("invalid_input", `${input.name} can't be a folder's name; ${problem}.`);
          if (name === path.basename(root)) return { text: `${root} is already called ${name}.`, data: { root, from: root } };
          const target = path.join(path.dirname(root), name);
          // Never overwrite an existing entry (including dangling symlinks or hard links), while allowing a case-only rename of the same folder.
          if (await hasRenameConflict(root, target)) throw new EngineError("conflict", `${target} is already there; give another name.`);
          await releaseProject(root, { moving: true });
          await Promise.all(noting);
          await renameFolder(root, target);
          const moved = await realpath(target);
          await registry.move(root, moved);
          await projectMoved(root, moved);
          const inside = context.cwd && isWithinPath(root, context.cwd);
          publish("project.renamed", { from: root, to: moved } satisfies ProjectRenamedEvent);
          return { text: `Renamed ${path.basename(root)} to ${name}: ${moved}${inside ? `\nThis shell is still in the old folder: cd ${shellPath(moved)}` : ""}`, data: { root: moved, from: root } };
        },
      }),
      defineEntry({
        name: "project_cover",
        command: ["project", "cover"],
        summary: "Choose the picture the project shows on its card",
        description: `Names a picture in the project (png, jpg, webp or gif) as its cover, written as \`cover\` in ${PROJECT_FILE}; --auto goes back to the last screenshot of the latest playtest, the cover a project has until one is chosen. With neither, says what the cover is now.`,
        risk: "write",
        scope: "project",
        positional: ["image"],
        input: Type.Object({
          image: Type.Optional(Type.String({ minLength: 1, description: "A picture inside the project" })),
          auto: Type.Boolean({ default: false, description: "Use the latest playtest's last screenshot again" }),
        }),
        async run(input, context) {
          const cwd = context.cwd ?? process.cwd();
          const root = await projectRoot(cwd);
          const settings = await readProjectSettings(root);
          const studioKind = (await chosenPlugin(root, settings)) ? "plugin" : (await chosenSkill(root, settings)) ? "skill" : undefined;
          if (studioKind) {
            const guidance =
              studioKind === "plugin"
                ? 'Plugin Studios do not use project cover in ohmygame.json; set "icon" in plugin/omg-plugin.json instead.'
                : "Skill Studios do not use project cover in ohmygame.json; place an optional cover.webp, cover.png, or cover.jpg inside skills/<name>/ instead.";
            if (input.image || input.auto) throw new EngineError("invalid_input", guidance);
            return { text: guidance, data: { root, kind: studioKind, from: "none" } };
          }
          const relative = (file: string) => path.relative(root, file).split(path.sep).join("/");
          if (input.image && input.auto) throw new EngineError("invalid_input", "Give a picture or --auto, not both.");
          if (!input.image && !input.auto) {
            const chosen = await chosenCover(root, settings);
            const shown = chosen ? undefined : ((await latestShot(root)) ?? (await latestCanvasCover(root)));
            const cover = chosen ?? shown;
            const text = chosen ? `The cover is ${relative(chosen)}.` : cover ? `The cover is the latest playtest's last screenshot: ${cover}` : "No cover yet: play the game (`omg play`) or choose a picture with `omg project cover <image>`.";
            return { text, data: { root, ...(chosen ? { cover: relative(chosen) } : {}), from: chosen ? "chosen" : cover ? "playtest" : "none" } };
          }
          const cover = await setPicture(root, cwd, "cover", input.image);
          publish("project.changed", { project: root, files: [PROJECT_FILE] } satisfies ProjectChangedEvent);
          return { text: cover ? `The cover is now ${cover}.` : "The cover is the latest playtest's last screenshot again.", data: { root, ...(cover ? { cover } : {}), from: cover ? "chosen" : "playtest" } };
        },
      }),
      defineEntry({
        name: "project_icon",
        command: ["project", "icon"],
        summary: "Choose what marks a game project in the sidebar and on its card",
        description: `For game/asset projects: names a picture in the project (png, jpg, webp or gif, best square) as its icon, written as \`icon\` in ${PROJECT_FILE}; the sidebar shows it before the cover. Or picks one of the default icons (--symbol) and its background (--tone 0-${PROJECT_TONES - 1}), written as \`symbol\`; a project without a picture or cover shows it on its card too. A picture and a symbol replace each other. --clear goes back to the default. Plugin Studios set \`icon\` in \`plugin/omg-plugin.json\`; Skill Studios derive their mark from the Skill (optional \`cover.*\` and \`metadata.ohmygame-categories\`).`,
        risk: "write",
        scope: "project",
        positional: ["image"],
        input: Type.Object({
          image: Type.Optional(Type.String({ minLength: 1, description: "A picture inside the project" })),
          symbol: Type.Optional(Type.Union(PROJECT_SYMBOLS.map((name) => Type.Literal(name)), { description: `One of the default icons: ${PROJECT_SYMBOLS.join(", ")}` })),
          tone: Type.Optional(Type.Integer({ minimum: 0, maximum: PROJECT_TONES - 1, description: "The default icon's background" })),
          clear: Type.Boolean({ default: false, description: "Back to the default: no picture, and a symbol picked from the name" }),
        }),
        async run(input, context) {
          const cwd = context.cwd ?? process.cwd();
          const root = await projectRoot(cwd);
          const settings = await readProjectSettings(root);
          const symbolGiven = input.symbol !== undefined || input.tone !== undefined;
          const studioKind = (await chosenPlugin(root, settings)) ? "plugin" : (await chosenSkill(root, settings)) ? "skill" : undefined;
          if (studioKind) {
            const guidance =
              studioKind === "plugin"
                ? 'Plugin Studios do not use project icon in ohmygame.json; set "icon" in plugin/omg-plugin.json instead.'
                : "Skill Studios do not use project icon or built-in symbols. Skills have no separate icon field; OhMyGame renders a deterministic monogram, an optional cover image (skills/<name>/cover.webp/png/jpg), and metadata.ohmygame-categories.";
            if (input.image || symbolGiven || input.clear) throw new EngineError("invalid_input", guidance);
            return { text: guidance, data: { root, kind: studioKind } };
          }
          if ([input.image, symbolGiven || undefined, input.clear || undefined].filter(Boolean).length > 1) throw new EngineError("invalid_input", "Give a picture, a symbol and tone, or --clear: one of them.");
          const describe = async () => {
            const chosen = await chosenIcon(root);
            const icon = chosen && path.relative(root, chosen).split(path.sep).join("/");
            const symbol = projectSymbol(path.basename(root), await chosenSymbol(root));
            const text = icon ? `The icon is ${icon}.` : `The icon is the default ${symbol.icon} on background ${symbol.tone}.`;
            return { text, data: { root, ...(icon ? { icon } : {}), symbol } };
          };
          if (!input.image && !symbolGiven && !input.clear) {
            const now = await describe();
            return now.data.icon ? now : { ...now, text: `${now.text} \`omg project icon <image>\` or \`--symbol\` chooses one.` };
          }
          const picture = input.image ? await projectPicture(root, cwd, input.image) : undefined;
          await changeSettings(root, (settings) => {
            if (input.clear) {
              delete settings.icon;
              delete settings.symbol;
            } else if (picture) {
              settings.icon = picture;
              delete settings.symbol;
            } else {
              const saved = settings.symbol;
              // A symbol this version can't read is left as it is, as compatibility.md says.
              if (saved !== undefined && (!saved || typeof saved !== "object" || Array.isArray(saved))) throw new EngineError("conflict", `"symbol" in ${PROJECT_FILE} isn't one this version reads, so it was left as it is.`);
              delete settings.icon;
              settings.symbol = { ...(saved as object | undefined), ...(input.symbol ? { icon: input.symbol } : {}), ...(input.tone !== undefined ? { tone: input.tone } : {}) };
            }
          });
          publish("project.changed", { project: root, files: [PROJECT_FILE] } satisfies ProjectChangedEvent);
          const now = await describe();
          return { ...now, text: now.text.replace(/^The icon is/, "The icon is now") };
        },
      }),
      defineEntry({
        name: "project_forget",
        command: ["project", "forget"],
        agents: false,
        summary: "Take a project off the projects list, optionally moving its folder to the system trash",
        description: "By default only the list changes: the folder and its files stay, and working in it again (or `omg init` there) puts it back. With --trash, the project's folder is also moved to the operating system's Trash / Recycle Bin (never permanently deleted). Its preview stops and its chats' idle agents close; not while an agent is working in it.",
        risk: "write",
        scope: "global",
        positional: ["folder"],
        input: Type.Object({
          folder: Type.Optional(Type.String({ minLength: 1, description: "The project's folder; the one you are in by default" })),
          trash: Type.Boolean({ default: false, description: "Also move the project's folder to the system Trash / Recycle Bin" }),
        }),
        async run(input, context) {
          const cwd = context.cwd ?? process.cwd();
          const given = input.folder ? path.resolve(cwd, expandTilde(cleanUserPath(input.folder, cwd))) : ((await findProject(cwd).catch(() => undefined)) ?? cwd);
          // The list holds real paths; a moved-away folder can only be named as it was.
          const root = await realpath(given).catch(() => given);
          if (!(await registry.has(root))) throw new EngineError("not_found", `${root} isn't on the projects list.`, { next: "omg project list" });
          const willTrash = Boolean(input.trash && existsSync(root));
          if (willTrash) {
            const known = (await registry.records()).map((entry) => entry.root);
            await assertSafeToTrash(root, home, config.get("projects.folder").value, known);
          }
          await releaseProject(root);
          await Promise.all(noting);
          if (willTrash) await moveToTrash(root);
          await registry.forget(root);
          const trashName = process.platform === "win32" ? "Recycle Bin" : "Trash";
          const text = willTrash
            ? `Moved ${path.basename(root)} to the ${trashName} and took it off the list.`
            : input.trash
              ? `Took ${path.basename(root)} off the list; ${root} was already gone.`
              : `Took ${path.basename(root)} off the list; ${root} is as it was.`;
          return { text, data: { root, trashed: willTrash } };
        },
      }),
    );
    catalog.register(
      defineEntry({
        name: "project_files",
        command: ["project", "files"],
        summary: "List the project's files",
        description: `The files of the project, folder by folder, with sizes. Leaves out .git, node_modules, root dist, .vite and .ohmygame (the engine's own work) by default; at most ${MAX_FILES}. With --dir, lists the direct children of one folder inside the project (including hidden or ignored folders, except .ohmygame/chats).`,
        risk: "read",
        scope: "project",
        input: Type.Object({
          dir: Type.Optional(Type.String({ minLength: 1, description: "List direct children of one folder inside the project, including hidden folders such as dist, node_modules or .ohmygame" })),
        }),
        async run(input, context) {
          const root = await projectRoot(context.cwd ?? process.cwd());
          watching.watch(root);
          if (input.dir !== undefined) {
            const { dir, files, folders, truncated } = await listProjectDir(root, input.dir);
            const lines = [
              ...folders.slice(0, 300).map((folder) => `${folder}/`),
              ...files.slice(0, Math.max(0, 300 - folders.length)).map((file) => `${file.path}  ${formatBytes(file.size)}`),
            ];
            const total = folders.length + files.length;
            const more = total - lines.length;
            const text = total
              ? [...lines, ...(more ? [`… and ${more} more`] : []), ...(truncated ? [`Stopped at ${MAX_FILES} items.`] : [])].join("\n")
              : "Empty folder.";
            return { text, data: { root, dir, files, folders, truncated } };
          }
          const [{ files, folders, hidden, truncated }, gitIgnoredSet] = await Promise.all([projectFiles(root), gitIgnored(root)]);
          const hiddenPrefixes = hidden.map((entry) => entry.path);
          const underHidden = (candidate: string) => hiddenPrefixes.some((prefix) => candidate === prefix || candidate.startsWith(`${prefix}/`));
          const ignored = gitIgnoredSet
            ? [...gitIgnoredSet].filter((entry) => !underHidden(entry)).sort()
            : [];
          const shown = files.slice(0, 300).map((file) => `${file.path}  ${formatBytes(file.size)}`);
          const more = files.length - shown.length;
          const text = files.length
            ? [...shown, ...(more ? [`… and ${more} more`] : []), ...(truncated ? [`Stopped at ${MAX_FILES} files.`] : [])].join("\n")
            : "No files yet.";
          return { text, data: { root, files, folders, hidden, ...(ignored.length ? { ignored } : {}), truncated } };
        },
      }),
    );
    catalog.register(...fileEntries(publish), ...gitEntries());
    catalog.register(
      defineEntry({
        name: "project_assets",
        command: ["project", "assets"],
        summary: "List the project's pictures, sounds, videos and models",
        description: "Media in the game's folders (inGame), then media generated into .ohmygame/media/ that the game doesn't use yet, newest first in each. Paths are relative to the project.",
        risk: "read",
        scope: "project",
        input: Type.Object({}),
        async run(_input, context) {
          const root = await projectRoot(context.cwd ?? process.cwd());
          const assets = await projectAssets(root);
          watching.watch(root);
          const group = (title: string, inGame: boolean) => {
            const lines = assets.filter((asset) => asset.inGame === inGame).map((asset) => `  ${asset.path}  ${asset.kind}  ${formatBytes(asset.size)}`);
            return lines.length ? [`${title} (${lines.length}):`, ...lines] : [];
          };
          const text = assets.length ? [...group("In the game", true), ...group("Generated", false)].join("\n") : "No pictures, sounds, videos or models yet.";
          return { text, data: { root, assets } };
        },
      }),
    );
    catalog.register(
      defineEntry({
        name: "project_reveal",
        command: ["project", "reveal"],
        agents: false,
        localOnly: true,
        summary: "Show a project file in Finder",
        description: "Opens the folder that holds a file of the project, the file selected, in Finder (Explorer on Windows, the file manager elsewhere). On the computer running the engine only.",
        risk: "read",
        scope: "project",
        positional: ["file"],
        input: Type.Object({ file: Type.String({ description: "A file of the project, relative to it; . opens the project's folder" }) }),
        async run(input, context) {
          const root = await projectRoot(context.cwd ?? process.cwd());
          const file = path.resolve(root, input.file);
          if (!isWithinPath(root, file)) throw new EngineError("invalid_input", `${input.file} isn't in the project.`);
          if (!existsSync(file)) throw new EngineError("not_found", `There is no ${input.file} in the project.`);
          // "." is the project itself: its folder opens, as OhMyGame's project menu's Open folder.
          const [command, ...args] =
            samePath(file, root)
              ? [process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open", root]
              : process.platform === "darwin" ? ["open", "-R", file] : process.platform === "win32" ? ["explorer", `/select,${file}`] : ["xdg-open", path.dirname(file)];
          await openProgram(command!, args).catch(() => {
            throw new EngineError("unavailable", `${command} couldn't be started to show the file.`);
          });
          const relative = path.relative(root, file).split(path.sep).join("/");
          if (!relative) return { text: "Opened the project's folder.", data: { root, file: "." } };
          return { text: `Showed ${relative}.`, data: { root, file: relative } };
        },
      }),
    );
    // A project made just before the engine stops is still written down.
    return {
      stop: async () => {
        stopRegistry();
        clearInterval(uploadSweep);
        for (const ticket of exportTickets.keys()) dropExportTicket(ticket);
        watching.close();
        await Promise.all(noting);
        await registry.flush();
        ProjectRegistry.release(home);
      },
    };
  };
}

/**
 * Names `image` (relative to `cwd`) in ohmygame.json as the project's cover or icon, or takes the name out when
 * there is none; returns the picture as ohmygame.json now has it.
 */
async function setPicture(root: string, cwd: string, key: "cover" | "icon", image: string | undefined): Promise<string | undefined> {
  const chosen = image ? await projectPicture(root, cwd, image) : undefined;
  await changeSettings(root, (settings) => {
    if (chosen) settings[key] = chosen;
    else delete settings[key];
  });
  return chosen;
}

/** `image` (relative to `cwd`) as ohmygame.json names it, once it's known to be a picture inside the project. */
async function projectPicture(root: string, cwd: string, image: string): Promise<string> {
  const picture = await realpath(path.resolve(cwd, image)).catch(() => {
    throw new EngineError("not_found", `There is no ${image}.`);
  });
  if (!isInsidePath(root, picture)) throw new EngineError("invalid_input", `${image} isn't in the project; copy it in first.`);
  if (!COVER_IMAGE.test(picture) || !(await stat(picture)).isFile()) throw new EngineError("invalid_input", `${image} isn't a png, jpg, webp or gif picture.`);
  return path.relative(root, picture).split(path.sep).join("/");
}
