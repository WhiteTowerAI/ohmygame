// Games a plugin builds for the web (its manifest's `web`): a Godot project, say, plays from the web export the
// Godot plugin makes in .ohmygame/build/web. The preview, `omg play` and `omg share publish` use that folder, and build it
// first when the project changed since the last build.
import type { Dirent } from "node:fs";
import { existsSync } from "node:fs";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { EntryCatalog } from "../core/catalog.ts";
import type { CallContext } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { isOsMetadata, isWithinPath, relativePath } from "../core/relative.ts";
import { parseJson } from "../core/stored.ts";
import { entryPrefix, installedPlugins, readManifest, type WebMatch } from "../plugins/manifest.ts";
import { builtFolder, buildGame, hasPendingInstall, needsBuildInstall } from "../share/pack.ts";
import { BUILD_FOLDER_SET, editorCaches, isPreviewSourceFile } from "./contents.ts";
import { chosenDesign, normalizeProjectRelative, projectPlugins } from "./paths.ts";

export interface WebBuild {
  plugin: string;
  /** The entry that builds it. */
  entry: string;
  /** The command a person runs for it, such as `omg godot export`. */
  command: string;
  /** Where the build is, absolute. */
  folder: string;
}

const MAX_WEB_MATCH_BYTES = 1024 * 1024;

interface WebMatchCheck {
  ok: boolean;
  target: string;
  actual?: string;
  invalidJson?: boolean;
}

async function evalWebMatch(root: string, rootReal: string, when: string, match: WebMatch): Promise<WebMatchCheck> {
  const rel = match.file ?? when;
  const target = match.json ? `${rel}'s ${match.json}` : rel;
  const resolved = await realpath(path.join(root, rel)).catch(() => undefined);
  if (!resolved || !isWithinPath(rootReal, resolved)) return { ok: false, target };
  const info = await stat(resolved).catch(() => undefined);
  if (!info?.isFile() || info.size > MAX_WEB_MATCH_BYTES) return { ok: false, target };
  const text = await readFile(resolved, "utf8").catch(() => undefined);
  if (text === undefined) return { ok: false, target };
  const prefixes = Array.isArray(match.prefix) ? match.prefix : [match.prefix];
  if (match.json) {
    let cursor: unknown;
    try {
      cursor = parseJson(text);
    } catch {
      return { ok: false, target: rel, invalidJson: true };
    }
    for (const key of match.json.split(".")) {
      if (!cursor || typeof cursor !== "object" || Array.isArray(cursor) || !Object.hasOwn(cursor, key)) {
        cursor = undefined;
        break;
      }
      cursor = (cursor as Record<string, unknown>)[key];
    }
    if (typeof cursor !== "string" || !cursor) return { ok: false, target };
    return { ok: prefixes.some((prefix) => cursor.startsWith(prefix)), target, actual: cursor };
  }
  const ok = text.split(/\r?\n/).some((line) => {
    const trimmed = line.trim();
    return prefixes.some((prefix) => trimmed.startsWith(prefix));
  });
  return { ok, target };
}

const formatExpected = (prefix: string | string[]) => (Array.isArray(prefix) ? prefix : [prefix]).map((item) => `${item}*`).join(" or ");

/** The web build an installed plugin makes for the project at `root`, if one does. */
export async function webBuildOf(home: string, catalog: EntryCatalog, root: string): Promise<WebBuild | undefined> {
  const plugins = path.join(home, "plugins");
  const active = new Set(installedPlugins(home));
  const starred = projectPlugins(root);
  const rootReal = await realpath(root).catch(() => path.resolve(root));
  const matched: { build: WebBuild; specific: boolean; starIndex: number; loaded: boolean }[] = [];
  const rejected: { plugin: string; match: WebMatch; check: WebMatchCheck }[] = [];
  const pluginNames = (await readdir(plugins).catch(() => [] as string[])).filter((name) => active.has(name)).sort();
  const manifests = await Promise.all(pluginNames.map((name) => readManifest(path.join(plugins, name)).catch(() => undefined)));
  for (const manifest of manifests) {
    if (!manifest?.web || !existsSync(path.join(root, manifest.web.when))) continue;
    const entry = `${entryPrefix(manifest.name)}_${manifest.web.build}`;
    const loadedEntry = catalog.get(entry);
    const command = loadedEntry?.descriptor.command ?? [manifest.name, ...manifest.web.build.split("_")];
    const build: WebBuild = { plugin: manifest.name, entry, command: `omg ${command.join(" ")}`, folder: path.join(root, manifest.web.folder) };
    if (manifest.web.match) {
      const check = await evalWebMatch(root, rootReal, manifest.web.when, manifest.web.match);
      if (!check.ok) {
        rejected.push({ plugin: manifest.name, match: manifest.web.match, check });
        continue;
      }
      matched.push({ build, specific: true, starIndex: starred.indexOf(manifest.name), loaded: Boolean(loadedEntry) });
    } else {
      matched.push({ build, specific: false, starIndex: starred.indexOf(manifest.name), loaded: Boolean(loadedEntry) });
    }
  }
  if (matched.length) {
    matched.sort(
      (a, b) =>
        Number(b.specific) - Number(a.specific) ||
        (a.starIndex >= 0 ? a.starIndex : Infinity) - (b.starIndex >= 0 ? b.starIndex : Infinity) ||
        Number(b.loaded) - Number(a.loaded) ||
        a.build.plugin.localeCompare(b.build.plugin),
    );
    return matched[0]!.build;
  }
  if (rejected.length && !existsSync(path.join(root, "index.html")) && !(await builtFolder(root))) {
    const first = rejected[0]!.check;
    const sameTarget = rejected.every((each) => each.check.target === first.target);
    const expectations = rejected
      .map((each) => `${each.plugin} expects ${sameTarget ? "" : `${each.check.target} `}${formatExpected(each.match.prefix)}`)
      .join("; ");
    if (first.invalidJson) throw new EngineError("invalid_input", `${first.target} is not valid JSON (${expectations}).`);
    if (sameTarget && first.actual !== undefined) {
      throw new EngineError("invalid_input", `${first.target} is "${first.actual}", which doesn't match any installed plugin (${expectations}).`);
    }
    if (sameTarget && rejected.every((each) => Boolean(each.match.json))) {
      throw new EngineError("invalid_input", `${first.target} is missing (${expectations}).`);
    }
    throw new EngineError(
      "invalid_input",
      sameTarget ? `${first.target} doesn't match any installed plugin (${expectations}).` : `This project doesn't match any installed web-build plugin (${expectations}).`,
    );
  }
  return undefined;
}

const FRESH_SCAN_CONCURRENCY = 32;

/** True when the build is there and no preview/build source file changed after it (non-game docs, dot-folders, and caches don't count). */
export async function webBuildFresh(root: string, build: Pick<WebBuild, "folder">): Promise<boolean> {
  // Whole milliseconds, as modifiedAt has them: a time set with utimes can come back as 556.999 for 557.
  const built = await stat(path.join(build.folder, "index.html")).catch(() => undefined);
  if (!built) return false;
  const inside = normalizeProjectRelative(path.relative(root, build.folder).split(path.sep).join("/"));
  const insideLower = inside.toLowerCase();
  const [design, caches] = await Promise.all([chosenDesign(root).catch(() => undefined), editorCaches(root)]);
  const builtAt = Math.ceil(built.mtimeMs);
  const options = { caches, design, buildFolder: inside };
  const skipDir = (name: string, folder: string, relative: string): boolean => {
    const lower = name.toLowerCase();
    if (name.startsWith(".") || lower === "node_modules" || isOsMetadata(name)) return true;
    if (folder === "" && (BUILD_FOLDER_SET.has(lower) || lower === "docs" || caches.has(name))) return true;
    return Boolean(insideLower && relative.toLowerCase() === insideLower);
  };

  // Short-circuiting BFS walk: prunes non-source subtrees before descending and stops on the first newer source file.
  const pending = [""];
  while (pending.length) {
    const batch = pending.splice(0, FRESH_SCAN_CONCURRENCY);
    const listed = await Promise.all(
      batch.map(async (current) => ({
        current,
        entries: await readdir(path.join(root, current), { withFileTypes: true }).catch(() => [] as Dirent[]),
      })),
    );
    const toStat: { relative: string; dirent: Dirent }[] = [];
    for (const { current, entries } of listed) {
      for (const dirent of entries) {
        if (dirent.isSymbolicLink()) continue;
        const relative = current ? `${current}/${dirent.name}` : dirent.name;
        if (dirent.isDirectory()) {
          if (!skipDir(dirent.name, current, relative)) pending.push(relative);
          continue;
        }
        if (dirent.isFile()) {
          if (isPreviewSourceFile(relative, options)) toStat.push({ relative, dirent });
          continue;
        }
        // Unknown dirent type (some filesystems): stat only when it could be a source file or unskipped folder.
        if (!skipDir(dirent.name, current, relative)) toStat.push({ relative, dirent });
      }
    }
    for (let start = 0; start < toStat.length; start += FRESH_SCAN_CONCURRENCY) {
      const chunk = toStat.slice(start, start + FRESH_SCAN_CONCURRENCY);
      const infos = await Promise.all(chunk.map(({ relative }) => lstat(path.join(root, relative)).catch(() => undefined)));
      for (let i = 0; i < chunk.length; i++) {
        const info = infos[i];
        const { relative } = chunk[i]!;
        if (!info || info.isSymbolicLink()) continue;
        if (info.isDirectory()) {
          pending.push(relative);
        } else if (info.isFile() && isPreviewSourceFile(relative, options) && Math.trunc(info.mtimeMs) > builtAt) {
          return false;
        }
      }
    }
  }
  return true;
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
