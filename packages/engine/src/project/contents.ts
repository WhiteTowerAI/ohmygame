// What is in a project: its files (`omg project files`) and its media
// (`omg project assets`), for people and agents finding their way around.
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";

/** Not the game's own files: tools, history, the engine's work and caches (`.godot` is Godot's import cache). */
const SKIP = new Set([".git", "node_modules", ".ohmygame", ".DS_Store", "dist", ".vite", ".godot"]);
export const MAX_FILES = 5000;

export interface ProjectFile {
  /** Relative to the project, with forward slashes. */
  path: string;
  size: number;
  modifiedAt: string;
}

/** Files under `folder` (relative to `root`), not following symlinks, at most `limit`. */
async function walk(root: string, folder: string, limit: number, skip: (name: string) => boolean): Promise<{ files: ProjectFile[]; truncated: boolean }> {
  const files: ProjectFile[] = [];
  const pending = [folder];
  while (pending.length) {
    const current = pending.shift()!;
    const names = (await readdir(path.join(root, current)).catch(() => [] as string[])).sort();
    for (const name of names) {
      if (skip(name)) continue;
      const relative = current ? `${current}/${name}` : name;
      const info = await lstat(path.join(root, relative)).catch(() => undefined);
      if (info?.isDirectory()) pending.push(relative);
      else if (info?.isFile()) {
        if (files.length === limit) return { files, truncated: true };
        files.push({ path: relative, size: info.size, modifiedAt: info.mtime.toISOString() });
      }
    }
  }
  return { files, truncated: false };
}

export function projectFiles(root: string, limit = MAX_FILES): Promise<{ files: ProjectFile[]; truncated: boolean }> {
  return walk(root, "", limit, (name) => SKIP.has(name));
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
  ".glb": "model",
  ".gltf": "model",
  ".fbx": "model",
  ".obj": "model",
};
export type AssetKind = "image" | "audio" | "video" | "model";

export interface ProjectAsset extends ProjectFile {
  kind: AssetKind;
  /** In the game's folders; otherwise generated and kept in .ohmygame/media/. */
  inGame: boolean;
}

/** Pictures, sounds, videos and models: the game's, then the generated ones; newest first in each. */
export async function projectAssets(root: string): Promise<ProjectAsset[]> {
  const [game, media] = await Promise.all([projectFiles(root), walk(root, ".ohmygame/media", MAX_FILES, (name) => name === ".DS_Store")]);
  const assets = (files: ProjectFile[], inGame: boolean) =>
    files
      .flatMap((file) => {
        const kind = KINDS[path.extname(file.path).toLowerCase()];
        return kind ? [{ ...file, kind, inGame }] : [];
      })
      .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  return [...assets(game.files, true), ...assets(media.files, false)];
}
