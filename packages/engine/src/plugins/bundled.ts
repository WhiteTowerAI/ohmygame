// The plugins that come with OhMyGame (plugins/ in this checkout, lib/omg/engine/plugins/ in a package): not installed
// until someone adds one, by name (`omg plugin add fal`), so nothing runs or asks for a key that wasn't chosen.
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { type Manifest, MANIFEST, readManifest } from "./manifest.ts";

/** A bundled plugin's name: a word, never a path or owner/repo. */
export const BUNDLED_NAME = /^[a-z][a-z0-9-]*$/;

/** plugins/ beside the bundled engine, else this checkout's; OMG_PLUGINS_DIR first (tests). */
export function bundledFolder(): string | undefined {
  const folders = process.env.OMG_PLUGINS_DIR !== undefined ? [process.env.OMG_PLUGINS_DIR] : [path.join(import.meta.dirname, "plugins"), path.resolve(import.meta.dirname, "../../../../plugins")];
  return folders.find((folder) => folder && existsSync(folder));
}

/** The bundled plugins that can be read, by name. */
export async function bundledPlugins(): Promise<{ folder: string; manifest: Manifest }[]> {
  const root = bundledFolder();
  if (!root) return [];
  const found: { folder: string; manifest: Manifest }[] = [];
  for (const name of (await readdir(root)).sort()) {
    const folder = path.join(root, name);
    if (!existsSync(path.join(folder, MANIFEST))) continue;
    const manifest = await readManifest(folder).catch(() => undefined);
    if (manifest?.name === name) found.push({ folder, manifest });
  }
  return found;
}
