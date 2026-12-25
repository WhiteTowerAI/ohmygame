// The plugins that come with OhMyGame (plugins/ in this checkout, lib/omg/engine/plugins/ in a package): not installed
// until someone adds one, by name (`omg plugin add fal`), so nothing runs or asks for a key that wasn't chosen.
// plugins/market.json names the official plugins released to the plugin index (as ohmygame/<name>, by
// WhiteTowerAI/ohmygame-plugins). Official media provider plugins stay bundled as offline seeds while also publishing
// independent signed updates through the index; all other market.json entries are excluded from the app package.
import { existsSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { SEEDED_PROVIDER_PLUGINS } from "../providers/specs.ts";
import { type Manifest, MANIFEST, readManifest } from "./manifest.ts";

/** A bundled plugin's name: a word, never a path or owner/repo. */
export const BUNDLED_NAME = /^[a-z][a-z0-9-]*$/;

/** plugins/ beside the bundled engine, else this checkout's; OMG_PLUGINS_DIR first (tests). */
export function bundledFolder(): string | undefined {
  const folders = process.env.OMG_PLUGINS_DIR !== undefined ? [process.env.OMG_PLUGINS_DIR] : [path.join(import.meta.dirname, "plugins"), path.resolve(import.meta.dirname, "../../../../plugins")];
  return folders.find((folder) => folder && existsSync(folder));
}

/** plugins/market.json: official plugins published to the v3 plugin index. */
export const MARKET_LIST = "market.json";

/** The names in `root`'s market.json; none when it has none. */
export function marketPlugins(root: string): string[] {
  try {
    const names: unknown = JSON.parse(readFileSync(path.join(root, MARKET_LIST), "utf8"));
    return Array.isArray(names) ? names.filter((name): name is string => typeof name === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Plugins in `root`'s market.json that are excluded from the bundled app package. Official media provider plugins stay
 * bundled as offline seeds even when listed in market.json for independent updates.
 */
export function excludedFromBundle(root: string): Set<string> {
  return new Set(marketPlugins(root).filter((name) => !SEEDED_PROVIDER_PLUGINS.has(name)));
}

/** The bundled plugins that can be read, by name. Parallelizes manifest reads. */
export async function bundledPlugins(): Promise<{ folder: string; manifest: Manifest }[]> {
  const root = bundledFolder();
  if (!root) return [];
  const excluded = excludedFromBundle(root);
  const names = (await readdir(root)).sort().filter((name) => !excluded.has(name));
  const found = await Promise.all(
    names.map(async (name) => {
      const folder = path.join(root, name);
      if (!existsSync(path.join(folder, MANIFEST))) return undefined;
      const manifest = await readManifest(folder).catch(() => undefined);
      return manifest?.name === name ? { folder, manifest } : undefined;
    }),
  );
  return found.filter((entry): entry is { folder: string; manifest: Manifest } => entry !== undefined);
}
