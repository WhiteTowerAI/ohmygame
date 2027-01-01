// A project as a ZIP and back, for moving it to another computer or starting from someone's game: `omg export` packs
// the folder, `omg new <folder> --from <zip or folder>` starts a project from one. What is only this computer's stays
// out both ways: dependencies, version control, environment files (they usually hold keys), a game's rebuildable
// build, and Next's own running state (jobs, playtests, the share link, history checkpoints). The rest of
// .ohmygame/ travels: the canvas and the generated media with what describes them, and the chats when asked for
// (they may hold what was said in private); or only the game, without any of OhMyGame's files.
//
// Also reads what the old app exported: a ZIP of the folder, or its first format (ohmygame-project.json and the
// files in workspace/).
import { isOsMetadata, isWithinPath, nameProblem } from "../core/relative.ts";
import { constants as fsConstants, existsSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { copyFile, lstat, mkdir, mkdtemp, open, readdir, realpath, rm, stat, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { EngineError } from "../core/errors.ts";
import { isClientDisconnect, markSourceStreamError, responseGone } from "../core/files.ts";
import { BUILD_FOLDER_SET, editorCaches, isChatInternalPath } from "./contents.ts";
import { PROJECT_FILE } from "./paths.ts";
import { type PackFile, PENDING_INSTALL_MARKER, writeZip } from "../share/pack.ts";
import { unzipFile } from "../core/zip.ts";

/** Larger than this isn't a game to move around as one file. */
export const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_FILES = 0xfffe;
const SKIP_ANYWHERE = new Set(["node_modules", ".git"]);
export const SHARE_STATE_FILE = ".ohmygame/share.json";
const SKIP_AT_ROOT = new Set([".ohmygame/jobs", ".ohmygame/playtest", ".ohmygame/browser", ".ohmygame/checkpoints", ".ohmygame/trash", SHARE_STATE_FILE, ".ohmygame/unnamed", ".ohmygame/local", ".ohmygame/build", `.ohmygame/${PENDING_INSTALL_MARKER}`, PENDING_INSTALL_MARKER, ".vite", ".godot", ".tmp"]);
const isEnvFile = (name: string) => {
  const lower = name.toLowerCase();
  return lower === ".env" || (lower.startsWith(".env.") && !/\.(example|sample|template)$/i.test(lower));
};
// The old app's first archive format.
const OLD_MANIFEST = "ohmygame-project.json";
const OLD_WORKSPACE = "workspace";

/** Where temporary export, share, import, example and diagnostic archives stage inside `<home>`. */
export function archiveCacheDir(home: string): string {
  return path.join(home, "cache", "archives");
}

/** Creates an exclusive temporary directory inside `<home>/cache/archives/` so crashed runs are swept on next startup. */
export async function createArchiveTempDir(home: string, prefix: string): Promise<string> {
  const dir = archiveCacheDir(home);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return mkdtemp(path.join(dir, prefix));
}

/** Removes leftover temporary archive entries from `<home>/cache/archives/`. */
export async function clearStaleArchives(home: string, entries?: readonly string[]): Promise<void> {
  const dir = archiveCacheDir(home);
  const names = entries ?? (await readdir(dir).catch(() => [] as string[]));
  await Promise.all(names.map((name) => rm(path.join(dir, name), { recursive: true, force: true }).catch(() => {})));
}

/** Streams a temporary ZIP archive as a download attachment and deletes its staging folder once streaming settles. */
export async function streamTempArchive(
  response: ServerResponse,
  file: string,
  folder: string,
  downloadName: string,
): Promise<void> {
  let handle: FileHandle | undefined;
  let handedOff = false;
  let sourceError = false;
  try {
    if (responseGone(response)) return;
    handle = await open(file, "r");
    const size = (await handle.stat()).size;
    if (responseGone(response)) return;
    const ascii = downloadName.replace(/[^\x20-\x7e]|["\\]/g, "_");
    response.writeHead(200, {
      "content-type": "application/zip",
      "content-length": size,
      "content-disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(downloadName).replace(/'/g, "%27")}`,
      "cache-control": "no-store",
    });
    if (size === 0) {
      response.end();
      return;
    }
    const stream = handle.createReadStream({ start: 0, end: size - 1, autoClose: true });
    stream.on("error", (err) => {
      if (!responseGone(response) || !isClientDisconnect(err, undefined, response)) sourceError = true;
    });
    handedOff = true;
    await pipeline(stream, response);
  } catch (cause) {
    if (sourceError) throw markSourceStreamError(cause);
    if (!isClientDisconnect(cause, undefined, response)) throw cause;
  } finally {
    if (handle && !handedOff) await handle.close().catch(() => {});
    await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}

function cleanExportName(raw: string): string {
  let name = [...raw]
    .map((char) => (char < " " || '<>:"/\\|?*'.includes(char) ? "_" : char))
    .join("")
    .trim()
    .replace(/[. ]+$/, "")
    .trim();
  if (!name) return "";
  if (nameProblem(name)) name = `_${name}`;
  return nameProblem(name) ? "" : name;
}

/** Turns a project title or folder name into a portable, cross-platform archive/folder name. */
export function sanitizeExportName(raw: string): string {
  return cleanExportName(raw) || "project";
}

/** The files of `folder` that move with the project, with forward slashes, sorted. */
export async function projectArchiveFiles(
  folder: string,
  options: { includeShare?: boolean; includeChats?: boolean } = {},
): Promise<{ files: PackFile[]; bytes: number }> {
  const built = existsSync(path.join(folder, "package.json"));
  const caches = await editorCaches(folder);
  const lowerCaches = new Set([...caches].map((name) => name.toLowerCase()));
  const files: PackFile[] = [];
  const walk = async (relative: string) => {
    for (const name of (await readdir(path.join(folder, relative))).sort()) {
      const child = relative ? `${relative}/${name}` : name;
      const lowerName = name.toLowerCase();
      const lowerChild = child.toLowerCase();
      const skipAtRoot = SKIP_AT_ROOT.has(lowerChild) && !(options.includeShare && lowerChild === SHARE_STATE_FILE);
      const skipChats = options.includeChats === false && isChatInternalPath(child);
      if (SKIP_ANYWHERE.has(lowerName) || isOsMetadata(name) || isEnvFile(name) || skipAtRoot || skipChats || (!relative && (lowerCaches.has(lowerName) || (built && BUILD_FOLDER_SET.has(lowerName))))) continue;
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

function filterExportFiles(root: string, files: PackFile[], out: string, choice: ExportChoice): PackFile[] {
  const relativeOut = path.relative(root, out).split(path.sep).join("/");
  // Names compared as Windows and macOS see them: .OhMyGame/Chats is the same folder there.
  const left = (file: string, name = file.toLowerCase()) =>
    file === relativeOut || (choice.gameOnly ? name === PROJECT_FILE || name.startsWith(".ohmygame/") : !choice.chats && name.startsWith(".ohmygame/chats/"));
  return files.filter((file) => !left(file.path));
}

/** Packs the project at `root` into a new zip at `out`. */
export async function exportProject(root: string, out: string, choice: ExportChoice = {}, signal?: AbortSignal): Promise<{ files: number; bytes: number }> {
  if (signal?.aborted) throw new EngineError("cancelled", "Cancelled.");
  const { files } = await projectArchiveFiles(root);
  const packed = filterExportFiles(root, files, out, choice);
  // The game alone goes in a folder named for the project, so starting from it keeps a game that is one folder (src/) as it is.
  const entries = choice.gameOnly
    ? packed.map((file) => ({ ...file, path: `${path.basename(root)}/${file.path}`, source: path.join(root, ...file.path.split("/")) }))
    : packed;
  const { bytes } = await writeZip(root, entries, out, { maxBytes: MAX_ARCHIVE_BYTES, purpose: "an export", signal });
  return { files: packed.length, bytes };
}

/** Packs multiple projects directly into one streaming zip at `out`, each under a unique sanitized top-level folder. */
export async function exportProjects(
  projects: readonly { root: string; folderName?: string }[],
  out: string,
  choice: ExportChoice = {},
  signal?: AbortSignal,
): Promise<{ files: number; bytes: number }> {
  const used = new Set<string>();
  const packed: PackFile[] = [];
  for (const project of projects) {
    if (signal?.aborted) throw new EngineError("cancelled", "Cancelled.");
    const safeBase = (project.folderName ? cleanExportName(project.folderName) : "") || sanitizeExportName(path.basename(project.root));
    let folder = safeBase;
    for (let suffix = 2; used.has(folder.toLowerCase()); suffix++) folder = `${safeBase}-${suffix}`;
    used.add(folder.toLowerCase());
    const { files } = await projectArchiveFiles(project.root);
    for (const file of filterExportFiles(project.root, files, out, choice)) {
      packed.push({
        path: `${folder}/${file.path}`,
        bytes: file.bytes,
        source: path.join(project.root, ...file.path.split("/")),
      });
      if (packed.length > MAX_FILES) throw new EngineError("invalid_input", `The selected projects have more than ${MAX_FILES.toLocaleString("en-US")} files to pack.`);
    }
  }
  const { bytes } = await writeZip("", packed, out, { maxBytes: MAX_ARCHIVE_BYTES, purpose: "an export", signal });
  return { files: packed.length, bytes };
}

/** The folder in an unpacked archive that holds the project: the one folder a zipped folder has, or the old format's workspace. */
async function projectIn(unpacked: string, unwrap = true): Promise<string> {
  const entries = (await readdir(unpacked, { withFileTypes: true })).filter((entry) => !SKIP_ANYWHERE.has(entry.name) && !isOsMetadata(entry.name));
  if (!entries.length) throw new EngineError("invalid_input", "The ZIP is empty.");
  const [only] = entries;
  if (unwrap && entries.length === 1 && only!.isDirectory() && !only!.name.startsWith(".")) return projectIn(path.join(unpacked, only!.name), false);
  if (entries.some((entry) => entry.name === OLD_MANIFEST) && entries.some((entry) => entry.name === OLD_WORKSPACE && entry.isDirectory())) return path.join(unpacked, OLD_WORKSPACE);
  return unpacked;
}

/**
 * Copies a project from `source`, a .zip or a folder, into the empty folder `root`, leaving out what only the computer
 * it came from needs. Returns the files copied; the caller adds ohmygame.json when it has none.
 */
export async function startFrom(
  source: string,
  root: string,
  progress: (message: string) => void,
  home?: string,
  signal?: AbortSignal,
  options: { includeShare?: boolean; includeChats?: boolean; written?: string[] } = {},
): Promise<string[]> {
  if (signal?.aborted) throw new EngineError("cancelled", "Cancelled.");
  const info = await stat(source).catch(() => {
    throw new EngineError("invalid_input", `There is no ${source}.`);
  });
  let staging: string | undefined;
  let from = source;
  try {
    if (info.isFile()) {
      if (info.size > MAX_ARCHIVE_BYTES) throw new EngineError("invalid_input", `${path.basename(source)} is larger than ${MAX_ARCHIVE_BYTES / 1024 ** 3} GB.`);
      progress(`Unpacking ${path.basename(source)}`);
      staging = home ? await createArchiveTempDir(home, "import-") : await mkdtemp(path.join(os.tmpdir(), "omg-import-"));
      await unzipFile(source, staging, { maxFiles: MAX_FILES, maxBytes: MAX_ARCHIVE_BYTES }, signal).catch((cause: Error) => {
        if (cause instanceof EngineError) throw cause;
        throw new EngineError("invalid_input", /can't be unpacked: no directory/.test(cause.message) ? `${path.basename(source)} isn't a ZIP.` : cause.message);
      });
      from = await projectIn(staging);
    } else if (info.isDirectory()) {
      const realSource = await realpath(source);
      const realTarget = await realpath(root);
      if (isWithinPath(realSource, realTarget)) throw new EngineError("invalid_input", "The new project can't be inside the folder it starts from.");
    } else throw new EngineError("invalid_input", `${source} is neither a .zip nor a folder.`);
    const { files } = await projectArchiveFiles(from, options);
    if (!files.length) throw new EngineError("invalid_input", `${path.basename(source)} has no files to start from.`);
    progress(`Copying ${files.length} file${files.length === 1 ? "" : "s"}`);
    for (const file of files) {
      if (signal?.aborted) throw new EngineError("cancelled", "Cancelled.");
      const target = path.join(root, ...file.path.split("/"));
      await mkdir(path.dirname(target), { recursive: true });
      await copyFile(path.join(from, ...file.path.split("/")), target, fsConstants.COPYFILE_EXCL);
      options.written?.push(file.path);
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
