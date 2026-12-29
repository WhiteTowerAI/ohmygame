// What is in a project: its files (`omg project files`) and its media
// (`omg project assets`), for people and agents finding their way around.
import type { BigIntStats, Dirent } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { readAssets, readJobs } from "../canvas/store.ts";
import { EngineError } from "../core/errors.ts";
import { isOsMetadata, isWithinPath } from "../core/relative.ts";
import { normalizeProjectRelative, PROJECT_FILE } from "./paths.ts";

/** OS clutter that never surfaces in project listings, even when showing hidden entries. */
export const OS_JUNK = new Set([".DS_Store", "Thumbs.db"]);
/** Not the game's own files: tools, history, the engine's work and caches (`.godot` is Godot's import cache). */
export const SKIP = new Set([".git", "node_modules", ".ohmygame", ".DS_Store", "Thumbs.db", ".vite", ".godot", ".tmp"]);
/** Build output folders excluded only at the project root so nested folders (e.g. `plugin/dist`) stay visible. */
export const SKIP_AT_ROOT = new Set(["dist"]);
/** Web build output folders recognized at the project root across preview, build, share, and export. */
export const BUILD_FOLDERS = ["dist", "build", "out"] as const;
export const BUILD_FOLDER_SET = new Set<string>(BUILD_FOLDERS);
const DOC_EXTENSIONS = /\.(?:md|markdown)$/i;
const ROOT_NOTE_EXTENSIONS = /\.(?:md|markdown|txt)$/i;
const TEMP_OR_LOG_FILE = /(?:\.(?:tmp|swp|swo|bak|pid|log|tsbuildinfo)|~)$/i;
export const MAX_FILES = 5000;
/** Media OhMyGame generated or brought in (canvas imports, asset sources), kept out of the game's folders. */
export const MEDIA_FOLDER = ".ohmygame/media";
/** Imported user media (uploads, drag-and-drop, canvas imports) kept beside generated media. */
export const IMPORTED_MEDIA = ".ohmygame/media/imported";

export interface ProjectFile {
  /** Relative to the project, with forward slashes. */
  path: string;
  size: number;
  modifiedAt: string;
}

export interface HiddenEntry {
  /** Relative to the project, with forward slashes. */
  path: string;
  folder: boolean;
}

const SCAN_CONCURRENCY = 32;

/** Whether a normalized POSIX relative path points at or inside `.ohmygame/chats`. */
export function isChatInternalPath(relative: string): boolean {
  const parts = relative.toLowerCase().split("/");
  return parts[0] === ".ohmygame" && parts[1] === "chats";
}

export interface PreviewSourceOptions {
  /** Top-level editor cache folders (from `editorCaches(root)`), e.g. Unity `Library/`, Unreal `Intermediate/`. */
  caches?: ReadonlySet<string>;
  /** Configured main design document path relative to the project root (`ohmygame.json`'s `design`). */
  design?: string;
  /** Build output folder relative to the project root (e.g. `dist`, `.ohmygame/build/web`) to exclude alongside `BUILD_FOLDERS`. */
  buildFolder?: string;
}

/**
 * Whether a project-relative file path can affect the running game preview or web build.
 * Excludes dotfiles/dotfolders, `node_modules`, OS metadata, build outputs, editor caches, temporary/swap/log
 * files, `ohmygame.json`, `docs/`, Markdown documentation (`*.md`/`*.markdown`), root `*.txt` notes, and the
 * project's configured `design` document so editing design or test notes never interrupts live gameplay or
 * invalidates web builds.
 */
export function isPreviewSourceFile(filePath: string, options: PreviewSourceOptions = {}): boolean {
  const normalized = normalizeProjectRelative(filePath);
  if (!normalized) return false;
  const parts = normalized.split("/");
  const top = parts[0]!;
  const topLower = top.toLowerCase();
  const base = parts.at(-1)!;
  const baseLower = base.toLowerCase();
  if (parts.some((part) => part.startsWith(".") || part.toLowerCase() === "node_modules" || isOsMetadata(part))) return false;
  if (BUILD_FOLDER_SET.has(topLower) || options.caches?.has(top)) return false;
  const normalizedLower = normalized.toLowerCase();
  if (options.buildFolder) {
    const inside = normalizeProjectRelative(options.buildFolder).toLowerCase();
    if (inside && (normalizedLower === inside || normalizedLower.startsWith(`${inside}/`))) return false;
  }
  if (TEMP_OR_LOG_FILE.test(base)) return false;
  if (normalizedLower === PROJECT_FILE || topLower === "docs") return false;
  if (options.design && normalizedLower === normalizeProjectRelative(options.design).toLowerCase()) return false;
  if (DOC_EXTENSIONS.test(baseLower)) return false;
  if (parts.length === 1 && ROOT_NOTE_EXTENSIONS.test(baseLower)) return false;
  return true;
}

/** Resolves a sorted list of non-symlink dirents into `files` and `folders` in bounded parallel `lstat` chunks. */
async function collectEntries(
  root: string,
  entries: { relative: string; dirent: Dirent }[],
  limit: number,
  files: ProjectFile[],
  folders: string[],
  options: { countFolders?: boolean; onFolder?: (relative: string) => void; stats?: Map<string, BigIntStats> } = {},
): Promise<boolean> {
  const { countFolders = false, onFolder, stats } = options;
  for (let start = 0; start < entries.length; start += SCAN_CONCURRENCY) {
    const chunk = entries.slice(start, start + SCAN_CONCURRENCY);
    const infos = await Promise.all(
      chunk.map(({ relative, dirent }) => {
        // Skip lstat for known directories (no size/mtime needed) and symlinks (excluded from results).
        if (dirent.isDirectory() || dirent.isSymbolicLink()) return undefined;
        return (stats ? lstat(path.join(root, relative), { bigint: true }) : lstat(path.join(root, relative))).catch(() => undefined);
      }),
    );
    for (let index = 0; index < chunk.length; index++) {
      const { relative, dirent } = chunk[index]!;
      const info = infos[index];
      if (dirent.isDirectory() || info?.isDirectory()) {
        if (countFolders && files.length + folders.length >= limit) return true;
        folders.push(relative);
        onFolder?.(relative);
      } else if (info?.isFile()) {
        if ((countFolders ? files.length + folders.length : files.length) >= limit) return true;
        if (stats) stats.set(relative, info as BigIntStats);
        // Truncate sub-millisecond mtimeMs so Date.parse(modifiedAt) matches serveFile's `?v=` revision exactly.
        const mtimeMs = typeof info.mtimeMs === "bigint" ? Number(info.mtimeMs) : Math.trunc(info.mtimeMs);
        files.push({ path: relative, size: Number(info.size), modifiedAt: new Date(mtimeMs).toISOString() });
      }
    }
  }
  return false;
}

/** Files under `folder` (relative to `root`), not following symlinks, at most `limit`. */
async function walk(
  root: string,
  folder: string,
  limit: number,
  skip: (name: string, folder: string, relative: string) => boolean,
  onSkipped?: (entry: { name: string; relative: string; dirent: Dirent }) => void,
  stats?: Map<string, BigIntStats>,
): Promise<{ files: ProjectFile[]; folders: string[]; truncated: boolean }> {
  const files: ProjectFile[] = [];
  const folders: string[] = [];
  const pending = [folder];
  while (pending.length) {
    // Process queued BFS directories in bounded parallel batches while preserving exact sorted BFS order.
    const batch = pending.splice(0, SCAN_CONCURRENCY);
    const dirEntries = await Promise.all(
      batch.map(async (current) => {
        const listed = await readdir(path.join(root, current), { withFileTypes: true }).catch(() => [] as Dirent[]);
        listed.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        const kept: { relative: string; dirent: Dirent }[] = [];
        for (const dirent of listed) {
          const relative = current ? `${current}/${dirent.name}` : dirent.name;
          if (skip(dirent.name, current, relative)) onSkipped?.({ name: dirent.name, relative, dirent });
          else kept.push({ relative, dirent });
        }
        return kept;
      }),
    );
    const truncated = await collectEntries(root, dirEntries.flat(), limit, files, folders, { onFolder: (relative) => pending.push(relative), stats });
    if (truncated) return { files, folders, truncated: true };
  }
  return { files, folders, truncated: false };
}

/**
 * What an editor keeps at the top of its projects for itself, made again from the project: Unity's Library and
 * Temp (tens of thousands of files), Unreal's Intermediate and DerivedDataCache, Cocos Creator's library, temp and
 * builds, and TapTap Maker's preview mirror and tooling caches. Only in their projects, so a web game's own
 * `Library` folder still counts.
 */
const EDITOR_CACHES: { marker: (names: string[], root: string) => boolean | Promise<boolean>; folders: string[] }[] = [
  { marker: (names) => names.includes("ProjectSettings") && names.includes("Assets"), folders: ["Library", "Temp", "Logs", "obj", "UserSettings", "MemoryCaptures"] },
  { marker: (names) => names.some((name) => name.endsWith(".uproject")), folders: ["Binaries", "Intermediate", "Saved", "DerivedDataCache"] },
  // Lowercase names are common, so only a project whose package.json names its Creator version.
  {
    marker: async (names, root) =>
      names.includes("assets") &&
      names.includes("settings") &&
      Boolean(
        await readFile(path.join(root, "package.json"), "utf8")
          .then((text) => (JSON.parse(text) as { creator?: { version?: unknown } } | null)?.creator?.version)
          .catch(() => undefined),
      ),
    folders: ["library", "temp", "local", "build"],
  },
  { marker: (names) => names.includes(".maker-mcp") || names.includes(".maker-preview"), folders: [".maker-preview", ".build", ".cache", ".cli", ".emmylua", ".installer", ".maker"] },
];

/** Top-level cache folders an editor keeps in `root`, made again from the project: left out of lists, checkpoints and exports. */
export async function editorCaches(root: string): Promise<Set<string>> {
  const top = await readdir(root).catch(() => [] as string[]);
  const found = await Promise.all(EDITOR_CACHES.map((editor) => editor.marker(top, root)));
  return new Set(EDITOR_CACHES.filter((_, index) => found[index]).flatMap((editor) => editor.folders));
}

/** The files under one of the project's folders that `projectFiles` leaves out, such as .ohmygame/canvas. */
export async function filesUnder(root: string, folder: string, stats?: Map<string, BigIntStats>): Promise<ProjectFile[]> {
  return (await walk(root, folder, Infinity, (name) => OS_JUNK.has(name), undefined, stats)).files;
}

/** The project's files, its folders (empty ones too) for a tree, and the skipped entries kept out by default. */
export async function projectFiles(
  root: string,
  limit = MAX_FILES,
  options?: { skipPaths?: ReadonlySet<string>; stats?: Map<string, BigIntStats> },
): Promise<{ files: ProjectFile[]; folders: string[]; hidden: HiddenEntry[]; truncated: boolean }> {
  const caches = await editorCaches(root);
  const skipPaths = options?.skipPaths;
  const hidden: HiddenEntry[] = [];
  const unknownHidden: string[] = [];
  const structurallySkipped = (name: string, folder: string) => SKIP.has(name) || (folder === "" && (SKIP_AT_ROOT.has(name) || caches.has(name)));
  const result = await walk(
    root,
    "",
    limit,
    (name, folder, relative) => structurallySkipped(name, folder) || Boolean(skipPaths?.has(relative)),
    ({ name, relative, dirent }) => {
      if (OS_JUNK.has(name) || dirent.isSymbolicLink() || skipPaths?.has(relative)) return;
      if (dirent.isDirectory()) hidden.push({ path: relative, folder: true });
      else if (dirent.isFile()) hidden.push({ path: relative, folder: false });
      else unknownHidden.push(relative);
    },
    options?.stats,
  );
  if (unknownHidden.length) {
    const resolved = await Promise.all(
      unknownHidden.map(async (relative) => {
        const info = await lstat(path.join(root, relative)).catch(() => undefined);
        if (!info || info.isSymbolicLink()) return undefined;
        return { path: relative, folder: info.isDirectory() };
      }),
    );
    for (const entry of resolved) if (entry) hidden.push(entry);
  }
  hidden.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { ...result, hidden };
}

/**
 * Direct children (non-recursive) of one folder inside `root`, including folders `projectFiles` hides (`dist`,
 * `node_modules`, `.ohmygame`, `.git`, editor caches). Never follows symlinks, never leaves `root`, and omits
 * `.ohmygame/chats` (matching `serveFile`).
 */
export async function listProjectDir(
  root: string,
  dir: string,
  limit = MAX_FILES,
): Promise<{ dir: string; files: ProjectFile[]; folders: string[]; truncated: boolean }> {
  const cleaned = dir.trim().replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
  const realRoot = await realpath(root).catch(() => path.resolve(root));
  const target = cleaned && cleaned !== "." ? path.resolve(realRoot, cleaned) : realRoot;
  if (!isWithinPath(realRoot, target)) throw new EngineError("invalid_input", `${dir} isn't in the project.`);
  const targetInfo = await lstat(target).catch(() => undefined);
  if (!targetInfo) throw new EngineError("not_found", `There is no ${cleaned || "."} in the project.`);
  if (targetInfo.isSymbolicLink()) throw new EngineError("invalid_input", `${dir} is a symbolic link and isn't listed from here.`);
  if (!targetInfo.isDirectory()) throw new EngineError("invalid_input", `${dir} is not a folder.`);
  const realTarget = await realpath(target).catch(() => undefined);
  if (!realTarget || !isWithinPath(realRoot, realTarget)) throw new EngineError("invalid_input", `${dir} isn't in the project.`);
  const relDir = path.relative(realRoot, realTarget).split(path.sep).join("/");
  if (relDir && isChatInternalPath(relDir)) throw new EngineError("invalid_input", ".ohmygame/chats is kept private by OhMyGame.");

  const listed = await readdir(realTarget, { withFileTypes: true }).catch(() => [] as Dirent[]);
  listed.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const kept: { relative: string; dirent: Dirent }[] = [];
  for (const dirent of listed) {
    if (OS_JUNK.has(dirent.name) || dirent.isSymbolicLink()) continue;
    const relative = relDir ? `${relDir}/${dirent.name}` : dirent.name;
    if (isChatInternalPath(relative)) continue;
    kept.push({ relative, dirent });
  }

  const files: ProjectFile[] = [];
  const folders: string[] = [];
  const truncated = await collectEntries(realRoot, kept, limit, files, folders, { countFolders: true });
  return { dir: relDir, files, folders, truncated };
}

const KINDS: Record<string, AssetKind> = {
  ".png": "image",
  ".jpg": "image",
  ".jpeg": "image",
  ".webp": "image",
  ".gif": "image",
  ".svg": "image",
  ".mp3": "audio",
  ".wav": "audio",
  ".ogg": "audio",
  ".m4a": "audio",
  ".mp4": "video",
  ".webm": "video",
  ".mov": "video",
  ".glb": "model",
  ".gltf": "model",
  ".fbx": "model",
  ".obj": "model",
};
export type AssetKind = "image" | "audio" | "video" | "model";

/** What a file is from its extension, when it is media. */
export const assetKind = (file: string): AssetKind | undefined => KINDS[path.extname(file).toLowerCase()];

export interface ProjectAsset extends ProjectFile {
  kind: AssetKind;
  /** In the game's folders; otherwise generated and kept in MEDIA_FOLDER. */
  inGame: boolean;
  /** How it came, as the canvas recorded it (.ohmygame/assets.json): made by a model, uploaded, or from an asset source. */
  origin?: "generated" | "uploaded" | "source";
  prompt?: string;
  /** The model that made it, `<provider>/<id>`. */
  model?: string;
  /** Where an asset source's file came from, and whom to credit. */
  credit?: { source: string; author?: string; license?: string; url?: string };
}

/** Pictures, sounds, videos and models: the game's, then the generated ones; newest first in each. */
export async function projectAssets(root: string): Promise<ProjectAsset[]> {
  const [game, media, recorded, jobs] = await Promise.all([
    projectFiles(root),
    walk(root, MEDIA_FOLDER, MAX_FILES, (name) => name === ".DS_Store"),
    // A record this version can't read says nothing about the files, which are listed anyway.
    readAssets(root).catch(() => ({})),
    readJobs(root),
  ]);
  const byPath = new Map(Object.entries(recorded).map(([id, asset]) => [asset.path, { id, asset }]));
  const models = new Map(jobs.flatMap((job) => (job.model ? (job.run?.files ?? []).map((file) => [file.assetId, `${job.model!.provider}/${job.model!.id}`] as const) : [])));
  const facts = (file: ProjectFile): Partial<ProjectAsset> => {
    const found = byPath.get(file.path);
    if (!found) return {};
    const { asset } = found;
    const from = asset.sourcedFrom as { source?: unknown; author?: unknown; license?: unknown; url?: unknown } | undefined;
    if (from && typeof from.source === "string") {
      const credit = Object.fromEntries(Object.entries(from).filter(([key, value]) => ["source", "author", "license", "url"].includes(key) && typeof value === "string"));
      return { origin: "source", credit: credit as ProjectAsset["credit"] & object };
    }
    if (asset.origin === "uploaded") return { origin: "uploaded" };
    if (asset.origin !== "generated") return {};
    const model = models.get(found.id);
    return { origin: "generated", ...(asset.prompt ? { prompt: asset.prompt } : {}), ...(model ? { model } : {}) };
  };
  const assets = (files: ProjectFile[], inGame: boolean) =>
    files
      .flatMap((file) => {
        const kind = KINDS[path.extname(file.path).toLowerCase()];
        return kind ? [{ ...file, kind, inGame, ...facts(file) }] : [];
      })
      .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  return [...assets(game.files, true), ...assets(media.files, false)];
}
