// Changing a project's files from the code panel, the CLI and agents (`omg file new|rename|delete|restore|open`):
// only inside the project, never through a symlink out of it. Deleting moves the file into the project's
// `.ohmygame/trash/`, where it can be brought back for 7 days: the engine has no Electron to put it in the system's
// trash, and a phone can undo it too. Opening in an editor is for the computer running the engine.
import { onPath, openProgram, refreshUserPath, userPathRead } from "../core/process.ts";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { constants, existsSync, type BigIntStats } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import type { CanvasChangedEvent, EventType, ProjectChangedEvent } from "@omg/protocol";
import { defineEntry, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { mergeLines } from "../core/line-diff.ts";
import { isWithinPath, nameProblem, samePath } from "../core/relative.ts";
import { keyedLock, replaceFile } from "../core/stored.ts";
import { assertProjectPathNames, changeSettings, chosenSkillSync, PROJECT_FILE, projectRoot } from "./paths.ts";
import { moveAssets, registerAsset, withCanvasLock } from "../canvas/store.ts";
import { UPLOADS } from "../core/server.ts";
import { assetKind, IMPORTED_MEDIA, isChatInternalPath } from "./contents.ts";

const TRASH = path.join(".ohmygame", "trash");
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** What the engine and tools keep for themselves: not files to change from here. */
const OWN = new Set([".ohmygame", ".git"]);

/** One thing in the project's recently deleted. */
export interface Deleted {
  id: string;
  /** Where it was, relative to the project. */
  path: string;
  folder: boolean;
  deletedAt: string;
}

const relativeOf = (root: string, file: string) => path.relative(root, file).split(path.sep).join("/");

const MAX_WRITE_BYTES = 1024 * 1024;
const writeLock = keyedLock();

/**
 * `given` (relative to the project, forward or back slashes) as a full path inside `root`: not the project itself,
 * not outside it, not in .ohmygame or .git (but for generated media, when `media`), not ohmygame.json, and the folder it is in really inside (no symlink out).
 */
export async function insideProjectFile(root: string, given: string, media = false): Promise<{ full: string; relative: string }> {
  const full = await inside(root, given, media);
  return { full, relative: relativeOf(root, full) };
}

async function inside(root: string, given: string, media = false, checkNames = false): Promise<string> {
  const cleaned = given.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
  const full = path.resolve(root, cleaned);
  const relative = path.relative(root, full);
  if (!cleaned.trim() || !relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new EngineError("invalid_input", `${given} isn't in the project.`);
  const segments = relative.split(path.sep);
  const top = segments[0]!;
  const topLower = top.toLowerCase();
  // Generated media may be copied (a trimmed video beside the one it came from), renamed, deleted and brought back.
  const inMedia = media && segments.length > 2 && topLower === ".ohmygame" && segments[1]!.toLowerCase() === "media";
  if (OWN.has(topLower) && !inMedia) throw new EngineError("invalid_input", `${top} is kept by OhMyGame and Git; its files aren't changed from here.`);
  if (relative.toLowerCase() === PROJECT_FILE) throw new EngineError("invalid_input", `${PROJECT_FILE} makes the folder a project; it isn't renamed or deleted from here.`);
  if (checkNames) assertProjectPathNames(root, full);
  // The nearest folder that is there must really be in the project, and not, through a link, in what it keeps.
  let folder = path.dirname(full);
  while (!existsSync(folder)) {
    const parent = path.dirname(folder);
    if (parent === folder) break;
    folder = parent;
  }
  const real = path.relative(root, await realpath(folder));
  if (real.startsWith("..") || path.isAbsolute(real)) throw new EngineError("invalid_input", `${given} isn't in the project.`);
  const [realTop = "", second = ""] = real.split(path.sep);
  const realTopLower = realTop.toLowerCase();
  const secondLower = second.toLowerCase();
  const isOhmygameDir = folder.toLowerCase() === path.join(root, ".ohmygame").toLowerCase() && real.toLowerCase() === ".ohmygame";
  if (OWN.has(realTopLower) && !(inMedia && (isOhmygameDir || (realTopLower === ".ohmygame" && secondLower === "media"))))
    throw new EngineError("invalid_input", `${realTop} is kept by OhMyGame and Git; its files aren't changed from here.`);
  return full;
}

/** A file or folder's name, as `nameProblem` allows. */
function checkName(name: string): string {
  const problem = nameProblem(name);
  if (problem) throw new EngineError("invalid_input", `${name} can't be a name; ${problem}.`);
  return name;
}

/**
 * Whether renaming `from` to `to` would overwrite an existing entry. Uses `lstat` (catching symlinks and
 * dangling symlinks, where `existsSync` returns false) and the parent directory listing (catching distinct
 * hard links whose `realpath` or inode matches `from`), while still allowing a case-only rename of the exact
 * same entry on a case-insensitive filesystem.
 */
export async function hasRenameConflict(from: string, to: string): Promise<boolean> {
  let targetStat: BigIntStats;
  try {
    targetStat = await lstat(to, { bigint: true });
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw cause;
  }
  const fromDir = path.dirname(from);
  const toDir = path.dirname(to);
  if (!samePath(fromDir, toDir)) return true;
  const fromName = path.basename(from);
  const toName = path.basename(to);
  const toLower = toName.toLowerCase();
  if (fromName.toLowerCase() !== toLower) return true;
  const [sourceStat, entries] = await Promise.all([
    lstat(from, { bigint: true }).catch(() => undefined),
    readdir(fromDir),
  ]);
  if (!sourceStat) return true;
  if (entries.includes(toName)) return true;
  if (entries.filter((entry) => entry.toLowerCase() === toLower).length !== 1) return true;
  if (sourceStat.dev !== targetStat.dev || sourceStat.ino !== targetStat.ino) return true;
  if (sourceStat.isSymbolicLink() !== targetStat.isSymbolicLink() || sourceStat.isDirectory() !== targetStat.isDirectory()) return true;
  return false;
}

async function trashed(root: string): Promise<Deleted[]> {
  const folder = path.join(root, TRASH);
  const names = await readdir(folder).catch(() => [] as string[]);
  const items: Deleted[] = [];
  for (const name of names.filter((each) => each.endsWith(".json"))) {
    try {
      const item = JSON.parse(await readFile(path.join(folder, name), "utf8")) as Deleted;
      if (typeof item.path === "string" && existsSync(path.join(folder, item.id))) items.push(item);
    } catch {
      // Not ours, or half written: left alone.
    }
  }
  return items.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
}

/** What was deleted more than 7 days ago goes for good. */
async function emptyOld(root: string, now = Date.now()): Promise<void> {
  const folder = path.join(root, TRASH);
  for (const item of await trashed(root)) {
    if (now - Date.parse(item.deletedAt) < KEEP_MS) continue;
    await rm(path.join(folder, item.id), { recursive: true, force: true });
    await rm(path.join(folder, `${item.id}.json`), { force: true });
  }
}

/** The editors `file open --with` knows, in OhMyGame's order, with what finds them. */
const EDITORS = [
  { id: "code", name: "VS Code", mac: "Visual Studio Code", command: "code" },
  { id: "zed", name: "Zed", mac: "Zed", command: "zed" },
] as const;
type Way = "default" | "reveal" | "text" | (typeof EDITORS)[number]["id"];

/** The editors on this computer: macOS asks Launch Services, elsewhere their commands on the PATH. */
export function installedEditors(): { id: string; name: string }[] {
  return EDITORS.filter((editor) => (process.platform === "darwin" ? spawnSync("open", ["-Ra", editor.mac], { stdio: "ignore", timeout: 5000 }).status === 0 : onPath(editor.command))).map(({ id, name }) => ({ id, name }));
}

/** What runs to open `file` the given way, on this computer. */
function opener(way: Way, file: string, folder: boolean): string[] {
  const mac = process.platform === "darwin";
  const windows = process.platform === "win32";
  const editor = EDITORS.find((each) => each.id === way);
  if (editor) return mac ? ["open", "-a", editor.mac, file] : [editor.command, file];
  if (way === "reveal" && !folder) return mac ? ["open", "-R", file] : windows ? ["explorer", `/select,${file}`] : ["xdg-open", path.dirname(file)];
  if (way === "text") {
    if (mac) return ["open", "-a", "TextEdit", file];
    if (windows) return ["notepad", file];
    throw new EngineError("invalid_input", "There is no text editor to name here; open it the default way or in an editor.");
  }
  return [mac ? "open" : windows ? "explorer" : "xdg-open", file];
}

function launch([command, ...args]: string[]): Promise<void> {
  return openProgram(command!, args).catch(() => {
    throw new EngineError("unavailable", `${command} couldn't be started.`);
  });
}

export function fileEntries(publish?: (type: EventType, data: unknown) => void): Entry[] {
  return [
    defineEntry({
      name: "file_new",
      command: ["file", "new"],
      agents: false,
      summary: "Make a file or folder in the project, empty or a copy of another file",
      description:
        "Makes an empty file (or with --folder, a folder) at a path in the project, with the folders it is in; with --from, a copy of that file (one on this computer, or one a page uploaded, as a trimmed video), which may also go in .ohmygame/media/. Never over something already there: with --free, a number is added to the name until it is free. Not elsewhere in .ohmygame, nor in .git.",
      risk: "write",
      scope: "project",
      positional: ["path"],
      input: Type.Object({
        path: Type.String({ minLength: 1, description: "Where, relative to the project, such as src/enemy.js" }),
        folder: Type.Boolean({ default: false, description: "Make a folder, not a file" }),
        from: Type.Optional(Type.String({ minLength: 1, description: "Copy this file" })),
        free: Type.Boolean({ default: false, description: "Add a number to the name when it is taken" }),
      }),
      async run(input, context) {
        const cwd = context.cwd ?? process.cwd();
        const root = await projectRoot(cwd);
        const source = input.from ? path.resolve(cwd, input.from) : undefined;
        const uploaded = Boolean(source && samePath(path.dirname(source), path.join(context.home, UPLOADS)));
        try {
          if (input.from && input.folder) throw new EngineError("invalid_input", "--from copies a file; leave out --folder.");
          let full = await inside(root, input.path, !!input.from, true);
          if (source && !(await stat(source).catch(() => undefined))?.isFile()) throw new EngineError("invalid_input", `There is no file ${input.from}.`);
          try {
            await mkdir(path.dirname(full), { recursive: true });
          } catch (cause) {
            const code = (cause as NodeJS.ErrnoException).code;
            if (code === "EEXIST" || code === "ENOTDIR") throw new EngineError("invalid_input", `Can't create ${relativeOf(root, full)}: a parent path is not a folder.`);
            throw cause;
          }
          const createAt = async (candidate: string): Promise<void> => {
            if (input.folder) await mkdir(candidate);
            else if (source) await copyFile(source, candidate, constants.COPYFILE_EXCL);
            else await writeFile(candidate, "", { flag: "wx" });
          };
          if (input.free) {
            const extension = input.folder ? "" : path.extname(full);
            const stem = full.slice(0, full.length - extension.length);
            for (let number = 1; ; number++) {
              const candidate = number === 1 ? full : `${stem} ${number}${extension}`;
              try {
                await createAt(candidate);
                full = candidate;
                break;
              } catch (cause) {
                if ((cause as NodeJS.ErrnoException).code === "EEXIST") continue;
                throw cause;
              }
            }
          } else {
            if (existsSync(full)) throw new EngineError("conflict", `${relativeOf(root, full)} is already there; give another name.`);
            try {
              await createAt(full);
            } catch (cause) {
              if ((cause as NodeJS.ErrnoException).code === "EEXIST") throw new EngineError("conflict", `${relativeOf(root, full)} is already there; give another name.`);
              throw cause;
            }
          }
          const relative = relativeOf(root, full);
          // Record imported media so the Assets panel shows Source: Uploaded (matching canvas_import).
          if (source && relative.startsWith(`${IMPORTED_MEDIA}/`) && assetKind(relative)) {
            await withCanvasLock(root, () => registerAsset(root, { name: path.basename(full), path: relative, origin: "uploaded" })).catch(() => {});
          }
          return { text: `${source ? "Copied to" : "Made"} ${relative}${input.folder ? "/" : ""}.`, data: { root, path: relative, folder: input.folder } };
        } finally {
          // A page's upload is consumed once, even if validation or copying failed.
          if (uploaded && source) await rm(source, { force: true }).catch(() => {});
        }
      },
    }),
    defineEntry({
      name: "file_write",
      command: ["file", "write"],
      agents: false,
      summary: "Save UTF-8 text to a file in the project, merging non-overlapping concurrent edits when --base is given",
      description: "Writes text to a file inside the project (creating parent folders when needed), atomically. Refuses .ohmygame, .git, ohmygame.json, symlinks and directories. With --base (the text this edit started from), performs a three-way line merge if the file on disk changed meanwhile without overlapping edits (returning merged: true and the written content), and fails with conflict when edits overlap.",
      risk: "write",
      scope: "project",
      positional: ["path"],
      input: Type.Object({
        path: Type.String({ minLength: 1, description: "The file, relative to the project, such as docs/design.md" }),
        content: Type.String({ maxLength: MAX_WRITE_BYTES, description: "The file's full UTF-8 text" }),
        base: Type.Optional(Type.String({ maxLength: MAX_WRITE_BYTES, description: "The text this edit started from; non-overlapping concurrent edits are merged, overlapping ones fail with conflict" })),
      }),
      async run(input, context) {
        const root = await projectRoot(context.cwd ?? process.cwd());
        const full = await inside(root, input.path, false, true);
        const relative = relativeOf(root, full);
        const { written, merged } = await writeLock(full.toLowerCase(), async () => {
          const info = await lstat(full).catch(() => undefined);
          if (info?.isSymbolicLink()) throw new EngineError("invalid_input", `${relative} is a symbolic link and isn't written from here.`);
          if (info?.isDirectory()) throw new EngineError("invalid_input", `${relative} is a folder, not a file.`);
          let written = input.content;
          let merged = false;
          if (input.base !== undefined) {
            if (!info && input.base !== "") throw new EngineError("conflict", `${relative} changed since this edit began; read it again and change that.`);
            const current = info ? await readFile(full, "utf8") : "";
            if (current !== input.base) {
              const resolved = mergeLines(input.base, current, input.content);
              if (resolved === undefined) throw new EngineError("conflict", `${relative} changed since this edit began; read it again and change that.`);
              written = resolved;
              merged = true;
            }
          }
          await mkdir(path.dirname(full), { recursive: true });
          const temporary = `${full}.${randomUUID()}.tmp`;
          try {
            await writeFile(temporary, written, { flag: "wx" });
            await replaceFile(temporary, full);
          } finally {
            await rm(temporary, { force: true });
          }
          return { written, merged };
        });
        const bytes = Buffer.byteLength(written, "utf8");
        const studioDir = chosenSkillSync(root);
        if (studioDir && isWithinPath(studioDir, full)) {
          publish?.("skills.changed", { project: root });
        }
        return {
          text: merged ? `Merged and saved ${relative}.` : `Saved ${relative}.`,
          data: { root, path: relative, bytes, ...(merged ? { merged: true, content: written } : {}) },
        };
      },
    }),
    defineEntry({
      name: "file_rename",
      command: ["file", "rename"],
      agents: false,
      summary: "Rename a file or folder in the project",
      description: "Gives a file or folder a new name in the same folder, never over something already there. References to it in the code aren't changed.",
      risk: "write",
      scope: "project",
      positional: ["path", "name"],
      input: Type.Object({
        path: Type.String({ minLength: 1, description: "The file or folder, relative to the project" }),
        name: Type.String({ minLength: 1, description: "Its new name, without slashes" }),
      }),
      async run(input, context) {
        const root = await projectRoot(context.cwd ?? process.cwd());
        const from = await inside(root, input.path, true);
        const relative = relativeOf(root, from);
        if (!(await lstat(from).catch(() => undefined))) throw new EngineError("not_found", `There is no ${relative} in the project.`);
        const to = await inside(root, path.join(path.dirname(relative), checkName(input.name)), true);
        const renamed = relativeOf(root, to);
        if (to === from) return { text: `${relative} is already called that.`, data: { root, from: relative, path: renamed } };
        // Never overwrite an existing entry (including dangling symlinks or hard links), while allowing a case-only rename of the same entry.
        if (await hasRenameConflict(from, to)) throw new EngineError("conflict", `${renamed} is already there; give another name.`);
        await replaceFile(from, to);
        // Media assets, canvas document/file nodes, and ohmygame.json's design/cover/icon follow the renamed path.
        const canvasMoved = await moveAssets(root, relative, renamed);
        if (canvasMoved) publish?.("canvas.changed", { project: root } satisfies CanvasChangedEvent);
        let settingsChanged = false;
        const relativeLower = relative.toLowerCase();
        const prefixLower = `${relativeLower}/`;
        await changeSettings(root, (settings) => {
          for (const key of ["design", "cover", "icon"] as const) {
            if (typeof settings[key] !== "string") continue;
            const current = settings[key].trim().replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
            const currentLower = current.toLowerCase();
            if (currentLower === relativeLower || currentLower.startsWith(prefixLower)) {
              settings[key] = renamed + current.slice(relative.length);
              settingsChanged = true;
            }
          }
        }).catch(() => {});
        if (settingsChanged) publish?.("project.changed", { project: root, files: [PROJECT_FILE] } satisfies ProjectChangedEvent);
        return { text: `Renamed ${relative} to ${renamed}.`, data: { root, from: relative, path: renamed } };
      },
    }),
    defineEntry({
      name: "file_delete",
      command: ["file", "delete"],
      agents: false,
      summary: "Delete a file or folder in the project, for 7 days undoable",
      description: "Moves a file or folder (with everything in it) into the project's recently deleted (.ohmygame/trash/), where `omg file restore` brings it back for 7 days. References to it in the code aren't changed.",
      risk: "write",
      scope: "project",
      positional: ["path"],
      input: Type.Object({ path: Type.String({ minLength: 1, description: "The file or folder, relative to the project" }) }),
      async run(input, context) {
        const root = await projectRoot(context.cwd ?? process.cwd());
        const full = await inside(root, input.path, true);
        const relative = relativeOf(root, full);
        const info = await lstat(full).catch(() => undefined);
        if (!info) throw new EngineError("not_found", `There is no ${relative} in the project.`);
        await emptyOld(root);
        const folder = path.join(root, TRASH);
        await mkdir(folder, { recursive: true });
        const id = `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
        const item: Deleted = { id, path: relative, folder: info.isDirectory(), deletedAt: new Date().toISOString() };
        await replaceFile(full, path.join(folder, id));
        await writeFile(path.join(folder, `${id}.json`), `${JSON.stringify(item, null, 2)}\n`);
        return { text: `Deleted ${relative}; \`omg file restore ${id}\` brings it back for 7 days.`, data: { root, ...item } };
      },
    }),
    defineEntry({
      name: "file_restore",
      command: ["file", "restore"],
      agents: false,
      summary: "Bring back a file or folder deleted in the last 7 days",
      description: "Puts what `omg file delete` (or the code panel) deleted back where it was, unless something is there now. Without an id, lists what can be brought back, newest first.",
      risk: "write",
      scope: "project",
      positional: ["id"],
      input: Type.Object({ id: Type.Optional(Type.String({ pattern: "^d[0-9a-z]+$", description: "Which one, as the list shows it" })) }),
      async run(input, context) {
        const root = await projectRoot(context.cwd ?? process.cwd());
        await emptyOld(root);
        const items = await trashed(root);
        if (!input.id) {
          const text = items.length ? items.map((item) => `${item.id}  ${item.path}${item.folder ? "/" : ""}  ${item.deletedAt}`).join("\n") : "Nothing was deleted in the last 7 days.";
          return { text, data: { root, deleted: items } };
        }
        const item = items.find((each) => each.id === input.id);
        if (!item) throw new EngineError("not_found", `Nothing deleted in the last 7 days is ${input.id}; \`omg file restore\` lists them.`);
        const to = await inside(root, item.path, true);
        if (await lstat(to).catch(() => undefined)) throw new EngineError("conflict", `${item.path} is there again; rename or delete it first.`);
        const folder = path.join(root, TRASH);
        await mkdir(path.dirname(to), { recursive: true });
        await replaceFile(path.join(folder, item.id), to);
        await rm(path.join(folder, `${item.id}.json`), { force: true });
        return { text: `Brought back ${item.path}.`, data: { root, path: item.path, folder: item.folder } };
      },
    }),
    defineEntry({
      name: "file_open",
      command: ["file", "open"],
      agents: false,
      localOnly: true,
      summary: "Open a project file in an editor, its default app, or its folder",
      description: `On the computer running the engine only. --with default (its default app; a folder opens in the file manager), reveal (shown in its folder), ${EDITORS.map((editor) => `${editor.id} (${editor.name})`).join(", ")}, or text (TextEdit on macOS, Notepad on Windows). Without a path, lists the editors found here.`,
      risk: "read",
      scope: "project",
      positional: ["path"],
      input: Type.Object({
        path: Type.Optional(Type.String({ minLength: 1, description: "The file or folder, relative to the project" })),
        with: Type.Union([Type.Literal("default"), Type.Literal("reveal"), Type.Literal("text"), ...EDITORS.map((editor) => Type.Literal(editor.id))], { default: "default", description: "How to open it" }),
      }),
      async run(input, context) {
        const root = await projectRoot(context.cwd ?? process.cwd());
        if (!input.path) {
          await userPathRead();
          const editors = installedEditors();
          return { text: editors.length ? `Editors found: ${editors.map((editor) => `${editor.name} (--with ${editor.id})`).join(", ")}.` : "No editor OhMyGame knows was found; files open in their default app.", data: { root, editors } };
        }
        // Read-only open/reveal works on any project entry (including ohmygame.json, dist/, and .ohmygame/),
        // except `.ohmygame/chats` and symlinks leading outside the project.
        const realRoot = await realpath(root).catch(() => path.resolve(root));
        const trimmed = input.path.trim();
        const cleaned = trimmed.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
        const full = trimmed === "." ? realRoot : path.resolve(realRoot, cleaned);
        if (!cleaned || !isWithinPath(realRoot, full)) throw new EngineError("invalid_input", `${input.path} isn't in the project.`);
        const real = await realpath(full).catch(() => undefined);
        if (!real) throw new EngineError("not_found", `There is no ${trimmed === "." ? "." : cleaned} in the project.`);
        if (!isWithinPath(realRoot, real)) throw new EngineError("invalid_input", `${trimmed === "." ? "." : cleaned} leads outside the project.`);
        const relative = relativeOf(realRoot, real) || ".";
        if (relative !== "." && isChatInternalPath(relative)) throw new EngineError("invalid_input", ".ohmygame/chats is kept private by OhMyGame.");
        const info = await lstat(real);
        const way = input.with as Way;
        const editor = EDITORS.find((each) => each.id === way);
        if (editor && !installedEditors().some((each) => each.id === editor.id)) {
          await refreshUserPath();
          if (!installedEditors().some((each) => each.id === editor.id)) throw new EngineError("not_found", `${editor.name} isn't installed here.`, { next: "omg file open" });
        }
        await launch(opener(way, real, info.isDirectory()));
        return { text: `Opened ${relative}${editor ? ` in ${editor.name}` : way === "reveal" ? " in its folder" : ""}.`, data: { root, path: relative, with: way } };
      },
    }),
  ];
}
