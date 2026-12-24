// Games a plugin builds for the web (its manifest's `web`): a Godot project, say, plays from the web export the
// Godot plugin makes in .ohmygame/build/web. The preview, `omg play` and `omg share publish` use that folder, and build it
// first when the project changed since the last build.
import { existsSync } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { EntryCatalog } from "../core/catalog.ts";
import type { CallContext } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { entryPrefix, installedPlugins, readManifest } from "../plugins/manifest.ts";
import { builtFolder, buildGame, hasPendingInstall, needsBuildInstall } from "../share/pack.ts";
import { isPreviewSourceFile, projectFiles } from "./contents.ts";
import { chosenDesign } from "./paths.ts";
import { relativePath } from "../core/relative.ts";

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
  const active = new Set(installedPlugins(home));
  for (const name of (await readdir(plugins).catch(() => [] as string[])).sort()) {
    if (!active.has(name)) continue;
    const manifest = await readManifest(path.join(plugins, name)).catch(() => undefined);
    if (!manifest?.web || !existsSync(path.join(root, manifest.web.when))) continue;
    const entry = `${entryPrefix(manifest.name)}_${manifest.web.build}`;
    const command = catalog.get(entry)?.descriptor.command ?? [manifest.name, ...manifest.web.build.split("_")];
    return { plugin: manifest.name, entry, command: `omg ${command.join(" ")}`, folder: path.join(root, manifest.web.folder) };
  }
  return undefined;
}

/** True when the build is there and no preview/build source file changed after it (non-game docs, dot-folders, and caches don't count). */
export async function webBuildFresh(root: string, build: Pick<WebBuild, "folder">): Promise<boolean> {
  // Whole milliseconds, as modifiedAt has them: a time set with utimes can come back as 556.999 for 557.
  const built = await stat(path.join(build.folder, "index.html")).catch(() => undefined);
  if (!built) return false;
  const inside = path.relative(root, build.folder).split(path.sep).join("/");
  // Every file: a change past the first MAX_FILES would leave the old build playing.
  const [design, { files }] = await Promise.all([chosenDesign(root).catch(() => undefined), projectFiles(root, Infinity)]);
  const builtAt = Math.ceil(built.mtimeMs);
  return files.every((file) => !isPreviewSourceFile(file.path, { design, buildFolder: inside }) || Date.parse(file.modifiedAt) <= builtAt);
}

/** Builds the project's web build when it is stale; returns it, or undefined for a game that plays from its folder. */
async function ensureWebBuild(home: string, catalog: EntryCatalog, root: string, context: CallContext): Promise<WebBuild | undefined> {
  const build = await webBuildOf(home, catalog, root);
  if (!build || (await webBuildFresh(root, build))) return build;
  const entry = catalog.get(build.entry);
  if (!entry) throw new EngineError("unavailable", `This game is built by the ${build.plugin} plugin, which didn't load. omg plugin list says why.`);
  context.progress(`Building: ${build.command}`);
  await entry.run({}, { ...context, cwd: root });
  if (!existsSync(path.join(build.folder, "index.html"))) throw new EngineError("failed", `${build.command} finished without ${relativePath(root, build.folder)}/index.html.`);
  return build;
}

type PlayableBuild = { folder: string; plugin?: true; web?: WebBuild } | undefined;

interface InFlightBuild {
  promise: Promise<PlayableBuild>;
  rebuild: boolean;
  install: boolean;
  installing: boolean;
  controller: AbortController;
  waiters: Set<(message: string, fraction?: number) => void>;
  lastProgress?: string;
}

const building = new Map<string, InFlightBuild>();

function waitForSettlement(promise: Promise<unknown>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new EngineError("cancelled", "Build cancelled"));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(new EngineError("cancelled", "Build cancelled"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
    );
  });
}

function attachBuild(entry: InFlightBuild, context: CallContext): Promise<PlayableBuild> {
  if (context.signal.aborted) return Promise.reject(new EngineError("cancelled", "Build cancelled"));
  if (entry.lastProgress) context.progress(entry.lastProgress);
  const report = (message: string, fraction?: number) => context.progress(message, fraction);
  entry.waiters.add(report);
  return new Promise<PlayableBuild>((resolve, reject) => {
    const leave = () => {
      entry.waiters.delete(report);
      // Only abort the shared underlying build once every caller waiting on it has left.
      if (entry.waiters.size === 0) entry.controller.abort();
    };
    const onAbort = () => {
      leave();
      reject(new EngineError("cancelled", "Build cancelled"));
    };
    context.signal.addEventListener("abort", onAbort, { once: true });
    entry.promise.then(
      (value) => {
        context.signal.removeEventListener("abort", onAbort);
        entry.waiters.delete(report);
        resolve(value);
      },
      (cause) => {
        context.signal.removeEventListener("abort", onAbort);
        entry.waiters.delete(report);
        reject(cause);
      },
    );
  });
}

async function ensurePlayableOnce(
  home: string,
  catalog: EntryCatalog,
  root: string,
  context: CallContext,
  options: { rebuild?: boolean; install?: boolean },
  onBuild?: () => void,
): Promise<PlayableBuild> {
  const plugin = await ensureWebBuild(home, catalog, root, context);
  if (plugin) return { folder: plugin.folder, plugin: true, web: plugin };
  const built = await builtFolder(root);
  if (!built || (!options.rebuild && !hasPendingInstall(root) && (await webBuildFresh(root, built)))) return built;
  onBuild?.();
  await buildGame(root, context.signal, { install: options.install ?? true, progress: context.progress });
  const after = await builtFolder(root);
  if (!after || !existsSync(path.join(after.folder, "index.html"))) throw new EngineError("failed", `${built.build} finished without an index.html in dist/, build/ or out/.`);
  return after;
}

/**
 * What the preview, `omg play`, web export and `omg share publish` serve: a plugin's build (as above), else, for a
 * game with a package.json build script (Vite and the like), what that build makes in dist/, build/ or out/, built
 * again (dependencies installed first when `install` is enabled) when a project file changed since (or always when
 * `rebuild` is set); else undefined, for a game that plays from its folder.
 * Concurrent calls with matching installation policy share a single in-flight build; calls with incompatible
 * installation policies serialize cleanly without inheriting each other's install authority or failures.
 */
export async function ensurePlayable(
  home: string,
  catalog: EntryCatalog,
  root: string,
  context: CallContext,
  options: { rebuild?: boolean; install?: boolean } = {},
): Promise<PlayableBuild> {
  if (context.signal.aborted) throw new EngineError("cancelled", "Build cancelled");
  const key = await realpath(root).catch(() => path.resolve(root));
  const wantInstall = options.install ?? true;
  let installing = false;
  while (true) {
    if (context.signal.aborted) throw new EngineError("cancelled", "Build cancelled");
    const existing = building.get(key);
    if (!existing) {
      installing = wantInstall && (await needsBuildInstall(root));
      if (context.signal.aborted) throw new EngineError("cancelled", "Build cancelled");
      if (building.has(key)) continue;
      break;
    }
    if (!wantInstall && existing.installing) {
      // Never let a no-install caller join or keep alive an active dependency installation.
      await waitForSettlement(existing.promise, context.signal);
      continue;
    }
    try {
      const result = await attachBuild(existing, context);
      if (options.rebuild && !existing.rebuild) continue;
      return result;
    } catch (cause) {
      if (context.signal.aborted) throw cause;
      // If a no-install build failed because dependencies are missing, a caller that allows installing retries cleanly.
      if (wantInstall && !existing.install && cause instanceof EngineError && cause.code === "invalid_input") continue;
      if (cause instanceof EngineError && cause.code === "cancelled") continue;
      throw cause;
    }
  }
  const controller = new AbortController();
  const entry: InFlightBuild = {
    promise: undefined!,
    rebuild: Boolean(options.rebuild),
    install: wantInstall,
    installing,
    controller,
    waiters: new Set(),
  };
  const sharedContext: CallContext = {
    ...context,
    signal: controller.signal,
    progress(message, fraction) {
      entry.lastProgress = message;
      for (const report of entry.waiters) report(message, fraction);
    },
  };
  entry.promise = ensurePlayableOnce(home, catalog, root, sharedContext, { ...options, install: wantInstall }, () => {
    entry.rebuild = true;
  }).finally(() => {
    if (building.get(key) === entry) building.delete(key);
  });
  // Suppress unhandled rejection if all waiters leave before settlement.
  entry.promise.catch(() => {});
  building.set(key, entry);
  return attachBuild(entry, context);
}
