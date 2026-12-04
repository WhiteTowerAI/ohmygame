// Games a plugin builds for the web (its manifest's `web`): a Godot project, say, plays from the web export the
// Godot plugin makes in .ohmygame/build/web. The preview, `omg play` and `omg share` use that folder, and build it
// first when the project changed since the last build.
import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { EntryCatalog } from "../catalog.ts";
import type { CallContext } from "../entry.ts";
import { EngineError } from "../errors.ts";
import { entryPrefix, readManifest } from "../plugins/manifest.ts";
import { projectFiles } from "./contents.ts";

export interface WebBuild {
  plugin: string;
  /** The entry that builds it. */
  entry: string;
  /** The command a person runs for it, such as `omg godot export`. */
  command: string;
  /** Where the build is, absolute. */
  folder: string;
}

/** The web build an installed plugin makes for the project at `root`, if one does. */
export async function webBuildOf(home: string, catalog: EntryCatalog, root: string): Promise<WebBuild | undefined> {
  const plugins = path.join(home, "plugins");
  for (const name of (await readdir(plugins).catch(() => [] as string[])).sort()) {
    const manifest = await readManifest(path.join(plugins, name)).catch(() => undefined);
    if (!manifest?.web || !existsSync(path.join(root, manifest.web.when))) continue;
    const entry = `${entryPrefix(manifest.name)}_${manifest.web.build}`;
    const command = catalog.get(entry)?.descriptor.command ?? [manifest.name, ...manifest.web.build.split("_")];
    return { plugin: manifest.name, entry, command: `omg ${command.join(" ")}`, folder: path.join(root, manifest.web.folder) };
  }
  return undefined;
}

/** True when the build is there and no project file changed after it (dot-folders, like Godot's .godot, don't count). */
export async function webBuildFresh(root: string, build: WebBuild): Promise<boolean> {
  const built = await stat(path.join(build.folder, "index.html")).catch(() => undefined);
  if (!built) return false;
  const inside = path.relative(root, build.folder).split(path.sep).join("/");
  const { files } = await projectFiles(root);
  return files.every((file) => file.path.split("/").some((part) => part.startsWith(".")) || file.path.startsWith(`${inside}/`) || Date.parse(file.modifiedAt) <= built.mtimeMs);
}

/** Builds the project's web build when it is stale; returns it, or undefined for a game that plays from its folder. */
export async function ensureWebBuild(home: string, catalog: EntryCatalog, root: string, context: CallContext): Promise<WebBuild | undefined> {
  const build = await webBuildOf(home, catalog, root);
  if (!build || (await webBuildFresh(root, build))) return build;
  const entry = catalog.get(build.entry);
  if (!entry) throw new EngineError("unavailable", `This game is built by the ${build.plugin} plugin, which didn't load. omg plugin list says why.`);
  context.progress(`Building: ${build.command}`);
  await entry.run({}, { ...context, cwd: root });
  if (!existsSync(path.join(build.folder, "index.html"))) throw new EngineError("failed", `${build.command} finished without ${path.relative(root, build.folder)}/index.html.`);
  return build;
}
