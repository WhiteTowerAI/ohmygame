// A project as a ZIP and back, for moving it to another computer or starting from someone's game: `omg export` packs
// the folder, `omg new <folder> --from <zip or folder>` starts a project from one. What is only this computer's stays
// out both ways: dependencies, version control, environment files (they usually hold keys), a game's rebuildable
// build, and Next's own running state (jobs, playtests, the share link, history checkpoints). The rest of
// .ohmygame/ travels: the canvas and the generated media with what describes them, and the chats when asked for
// (they may hold what was said in private); or only the game, without any of OhMyGame's files.
//
// Also reads what the old app exported: a ZIP of the folder, or its first format (ohmygame-project.json and the
// files in workspace/).
import { isWithinPath } from "../core/relative.ts";
import { existsSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EngineError } from "../core/errors.ts";
import { editorCaches } from "./contents.ts";
import { PROJECT_FILE } from "./paths.ts";
import { type PackFile, writeZip } from "../share/pack.ts";
import { unzip } from "../core/zip.ts";

/** Larger than this isn't a game to move around as one file. */
export const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_FILES = 0xffff;
const SKIP_ANYWHERE = new Set(["node_modules", ".git", ".DS_Store", "__MACOSX", "Thumbs.db"]);
const SKIP_AT_ROOT = new Set([".ohmygame/jobs", ".ohmygame/playtest", ".ohmygame/checkpoints", ".ohmygame/trash", ".ohmygame/share.json", ".ohmygame/unnamed", ".ohmygame/local", ".ohmygame/build", ".ohmygame-install-pending", ".vite", ".godot", ".tmp"]);
/** Made again by the game's build script. */
const BUILD_FOLDERS = new Set(["dist", "build", "out"]);
const isEnvFile = (name: string) => name === ".env" || (name.startsWith(".env.") && !/\.(example|sample|template)$/.test(name));
// The old app's first archive format.
const OLD_MANIFEST = "ohmygame-project.json";
const OLD_WORKSPACE = "workspace";

/** The files of `folder` that move with the project, with forward slashes, sorted. */
export async function projectArchiveFiles(folder: string): Promise<{ files: PackFile[]; bytes: number }> {
  const built = existsSync(path.join(folder, "package.json"));
  const caches = await editorCaches(folder);
  const files: PackFile[] = [];
  const walk = async (relative: string) => {
    for (const name of (await readdir(path.join(folder, relative))).sort()) {
      const child = relative ? `${relative}/${name}` : name;
      if (SKIP_ANYWHERE.has(name) || isEnvFile(name) || SKIP_AT_ROOT.has(child) || (!relative && (caches.has(name) || (built && BUILD_FOLDERS.has(name))))) continue;
      const info = await lstat(path.join(folder, child));
      // Links could point anywhere on this computer; they're left out.
      if (info.isDirectory()) await walk(child);
      else if (info.isFile()) files.push({ path: child, bytes: info.size });
      if (files.length > MAX_FILES) throw new EngineError("invalid_input", `${folder} has more than ${MAX_FILES.toLocaleString("en-US")} files to pack.`);
    }
  };
  await walk("");
  return { files, bytes: files.reduce((total, file) => total + file.bytes, 0) };
}

/** What an export leaves out besides what never moves: the chats unless asked for, or all of OhMyGame's files for the game alone. */
export interface ExportChoice {
  chats?: boolean;
  gameOnly?: boolean;
}

/** Packs the project at `root` into a new zip at `out`. */
export async function exportProject(root: string, out: string, choice: ExportChoice = {}): Promise<{ files: number; bytes: number }> {
  const relativeOut = path.relative(root, out).split(path.sep).join("/");
  const { files } = await projectArchiveFiles(root);
  // Names compared as Windows and macOS see them: .OhMyGame/Chats is the same folder there.
  const left = (file: string, name = file.toLowerCase()) =>
    file === relativeOut || (choice.gameOnly ? name === PROJECT_FILE || name.startsWith(".ohmygame/") : !choice.chats && name.startsWith(".ohmygame/chats/"));
  const packed = files.filter((file) => !left(file.path));
  // The game alone goes in a folder named for the project, so starting from it keeps a game that is one folder (src/) as it is.
  const { bytes } = choice.gameOnly
    ? await writeZip(path.dirname(root), packed.map((file) => ({ ...file, path: `${path.basename(root)}/${file.path}` })), out, MAX_ARCHIVE_BYTES, {}, "an export")
    : await writeZip(root, packed, out, MAX_ARCHIVE_BYTES, {}, "an export");
  return { files: packed.length, bytes };
}

/** The folder in an unpacked archive that holds the project: the one folder a zipped folder has, or the old format's workspace. */
async function projectIn(unpacked: string, unwrap = true): Promise<string> {
  const entries = (await readdir(unpacked, { withFileTypes: true })).filter((entry) => !SKIP_ANYWHERE.has(entry.name));
  if (!entries.length) throw new EngineError("invalid_input", "The ZIP is empty.");
  const [only] = entries;
  if (unwrap && entries.length === 1 && only!.isDirectory() && !only!.name.startsWith(".") && only!.name !== OLD_WORKSPACE) return projectIn(path.join(unpacked, only!.name), false);
  if (entries.some((entry) => entry.name === OLD_MANIFEST) && entries.some((entry) => entry.name === OLD_WORKSPACE && entry.isDirectory())) return path.join(unpacked, OLD_WORKSPACE);
  return unpacked;
}

/**
 * Copies a project from `source`, a .zip or a folder, into the empty folder `root`, leaving out what only the computer
 * it came from needs. Returns the files copied; the caller adds ohmygame.json when it has none.
 */
export async function startFrom(source: string, root: string, progress: (message: string) => void): Promise<string[]> {
  const info = await stat(source).catch(() => {
    throw new EngineError("invalid_input", `There is no ${source}.`);
  });
  let staging: string | undefined;
  let from = source;
  try {
    if (info.isFile()) {
      if (info.size > MAX_ARCHIVE_BYTES) throw new EngineError("invalid_input", `${path.basename(source)} is larger than ${MAX_ARCHIVE_BYTES / 1024 ** 3} GB.`);
      progress(`Unpacking ${path.basename(source)}`);
      staging = await mkdtemp(path.join(os.tmpdir(), "omg-import-"));
      await unzip(await readFile(source), staging, { maxFiles: MAX_FILES, maxBytes: MAX_ARCHIVE_BYTES }).catch((cause: Error) => {
        throw new EngineError("invalid_input", /can't be unpacked: no directory/.test(cause.message) ? `${path.basename(source)} isn't a ZIP.` : cause.message);
      });
      from = await projectIn(staging);
    } else if (info.isDirectory()) {
      const real = path.resolve(source);
      const target = path.resolve(root);
      if (isWithinPath(real, target)) throw new EngineError("invalid_input", "The new project can't be inside the folder it starts from.");
    } else throw new EngineError("invalid_input", `${source} is neither a .zip nor a folder.`);
    const { files } = await projectArchiveFiles(from);
    if (!files.length) throw new EngineError("invalid_input", `${path.basename(source)} has no files to start from.`);
    progress(`Copying ${files.length} file${files.length === 1 ? "" : "s"}`);
    for (const file of files) {
      const target = path.join(root, ...file.path.split("/"));
      await mkdir(path.dirname(target), { recursive: true });
      await copyFile(path.join(from, ...file.path.split("/")), target);
    }
    return files.map((file) => file.path);
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true });
  }
}

export const DAY_MS = 24 * 60 * 60 * 1000;

/** Removes uploads older than `age`. */
export async function forgetUploads(folder: string, age: number): Promise<void> {
  for (const name of await readdir(folder).catch(() => [] as string[])) {
    const file = path.join(folder, name);
    const info = await stat(file).catch(() => undefined);
    if (info && Date.now() - info.mtimeMs > age) await rm(file, { force: true }).catch(() => {});
  }
}
