// What is in a project: its files (`omg project files`) and its media
// (`omg project assets`), for people and agents finding their way around.
import type { Dirent } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { readAssets, readJobs } from "../canvas/store.ts";

/** Not the game's own files: tools, history, the engine's work and caches (`.godot` is Godot's import cache). */
export const SKIP = new Set([".git", "node_modules", ".ohmygame", ".DS_Store", "dist", ".vite", ".godot", ".tmp"]);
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

const SCAN_CONCURRENCY = 32;

/** Files under `folder` (relative to `root`), not following symlinks, at most `limit`. */
async function walk(root: string, folder: string, limit: number, skip: (name: string, folder: string, relative: string) => boolean): Promise<{ files: ProjectFile[]; folders: string[]; truncated: boolean }> {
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
          if (!skip(dirent.name, current, relative)) kept.push({ relative, dirent });
        }
        return kept;
      }),
    );
    const entries = dirEntries.flat();
    for (let start = 0; start < entries.length; start += SCAN_CONCURRENCY) {
      const chunk = entries.slice(start, start + SCAN_CONCURRENCY);
      const infos = await Promise.all(
        chunk.map(({ relative, dirent }) => {
          // Skip lstat for known directories (no size/mtime needed) and symlinks (excluded from results).
          if (dirent.isDirectory() || dirent.isSymbolicLink()) return undefined;
          return lstat(path.join(root, relative)).catch(() => undefined);
        }),
      );
      for (let index = 0; index < chunk.length; index++) {
        const { relative, dirent } = chunk[index]!;
        const info = infos[index];
        if (dirent.isDirectory() || info?.isDirectory()) {
          pending.push(relative);
          folders.push(relative);
        } else if (info?.isFile()) {
          if (files.length === limit) return { files, folders, truncated: true };
          // Truncate sub-millisecond mtimeMs so Date.parse(modifiedAt) matches serveFile's `?v=` revision exactly.
          files.push({ path: relative, size: info.size, modifiedAt: new Date(Math.trunc(info.mtimeMs)).toISOString() });
        }
      }
    }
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
export async function filesUnder(root: string, folder: string): Promise<ProjectFile[]> {
  return (await walk(root, folder, Infinity, (name) => name === ".DS_Store")).files;
}

/** The project's files, and its folders (empty ones too) for a tree. */
export async function projectFiles(root: string, limit = MAX_FILES, options?: { skipPaths?: ReadonlySet<string> }): Promise<{ files: ProjectFile[]; folders: string[]; truncated: boolean }> {
  const caches = await editorCaches(root);
  const skipPaths = options?.skipPaths;
  return walk(root, "", limit, (name, folder, relative) => SKIP.has(name) || (folder === "" && caches.has(name)) || Boolean(skipPaths?.has(relative)));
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
