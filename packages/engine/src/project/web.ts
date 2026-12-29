// Games a plugin builds for the web (its manifest's `web`): a Godot project, say, plays from the web export the
// Godot plugin makes in .ohmygame/build/web. The preview, `omg play` and `omg share publish` use that folder, and build it
// first when the project changed since the last build.
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { EntryCatalog } from "../core/catalog.ts";
import type { CallContext } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { isInsidePath, isWithinPath, relativePath } from "../core/relative.ts";
import { parseJson } from "../core/stored.ts";
import { entryPrefix, type WebMatch } from "../plugins/manifest.ts";
import { type PluginSnapshot, readPluginSnapshot } from "../plugins/inventory.ts";
import { builtFolder, buildGame, hasPendingInstall, needsBuildInstall } from "../share/pack.ts";
import { isPreviewSourceFile, projectFiles } from "./contents.ts";
import { chosenDesign, normalizeProjectRelative, projectPlugins } from "./paths.ts";
import { watchKey } from "./watch.ts";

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

/** The web build an active, version-compatible plugin makes for the project at `root`, if one does. */
export async function webBuildOf(home: string, catalog: EntryCatalog, root: string, snapshot?: PluginSnapshot): Promise<WebBuild | undefined> {
  const active = (snapshot ?? readPluginSnapshot(home)).active;
  const starred = projectPlugins(root);
  const rootReal = await realpath(root).catch(() => path.resolve(root));
  const matched: { build: WebBuild; specific: boolean; starIndex: number; loaded: boolean }[] = [];
  const rejected: { plugin: string; match: WebMatch; check: WebMatchCheck }[] = [];
  for (const { manifest } of active) {
    if (!manifest.web || !existsSync(path.join(root, manifest.web.when))) continue;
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

interface FileStamp {
  mtimeMs: number;
  size: number;
}

interface BuiltFileStamp extends FileStamp {
  ino: number;
  ctimeMs: number;
}

interface RecordedBuild {
  /** Canonical path of the served build output folder. */
  folder: string;
  /** `Math.trunc(mtimeMs)` of `<folder>/index.html` right after the build finished. */
  builtMtimeMs: number;
  /** Byte size of `<folder>/index.html` right after the build finished. */
  builtSize: number;
  /** Preview-source file stamps observed right after the build finished. */
  files: Map<string, FileStamp>;
  /** Detailed inode/ctime stamps for files written during that build so same-size preserved-mtime replacements still invalidate freshness. */
  writtenFiles: Map<string, BuiltFileStamp>;
}

interface FailedBuild {
  /** Canonical path of the build output folder targeted by the failed/cancelled build. */
  folder: string;
  /** `Math.trunc(mtimeMs)` of `<folder>/index.html` left on disk after failure, if any. */
  builtMtimeMs?: number;
  /** Byte size of `<folder>/index.html` left on disk after failure, if any. */
  builtSize?: number;
}

interface ProjectBuildState {
  lastBuild?: RecordedBuild;
  /** Set when our own build failed or was cancelled so partial/stale outputs never pass the mtime fallback. */
  failedBuild?: FailedBuild;
  /** Project-relative build output folder (lowercase POSIX) for suppressing custom plugin build folders even before preview open or on failed builds. */
  buildFolderLower?: string;
  /** Preview-source files created or updated by our own recent web build, keyed by `relativeKey(path)`. */
  suppressedWrites: Map<string, BuiltFileStamp>;
  /** Preview-source files deleted by our own recent web build, keyed by `relativeKey(path)` -> expiry timestamp. */
  suppressedDeleted: Map<string, number>;
  /** Preview-source paths present after the latest build (or observed existing since), to distinguish transient build files. */
  presentFiles: Set<string>;
  /** Expiry timestamp for suppressing delayed ENOENT notifications from transient files created & deleted mid-build. */
  transientUntil: number;
}

const MAX_BUILD_STATES = 64;
/** Window to suppress delayed OS watcher notifications (e.g. macOS FSEvents) for files deleted by our own build. */
const DELETED_SUPPRESS_MS = 10_000;

const buildStates = new Map<string, ProjectBuildState>();
const activeBuilds = new Map<string, Promise<void>>();

function canonicalRootSync(root: string): string {
  try {
    return watchKey(realpathSync(root));
  } catch {
    return watchKey(root);
  }
}

async function canonicalRoot(root: string): Promise<string> {
  return watchKey(await realpath(root).catch(() => path.resolve(root)));
}

function relativeKey(relative: string): string {
  return process.platform === "win32" ? relative.toLowerCase() : relative;
}

function touchBuildState(key: string): ProjectBuildState {
  let state = buildStates.get(key);
  if (state) {
    buildStates.delete(key);
    buildStates.set(key, state);
    return state;
  }
  state = { suppressedWrites: new Map(), suppressedDeleted: new Map(), presentFiles: new Set(), transientUntil: 0 };
  buildStates.set(key, state);
  if (buildStates.size > MAX_BUILD_STATES) {
    const oldest = buildStates.keys().next().value;
    if (oldest !== undefined) buildStates.delete(oldest);
  }
  return state;
}

function readBuiltStamp(filePath: string): BuiltFileStamp | undefined {
  let info;
  try {
    info = lstatSync(filePath);
  } catch {
    return undefined;
  }
  if (!info.isFile()) return undefined;
  return { ino: info.ino, size: info.size, mtimeMs: Math.trunc(info.mtimeMs), ctimeMs: Math.trunc(info.ctimeMs) };
}

function sameBuiltStamp(left: BuiltFileStamp, right: BuiltFileStamp): boolean {
  return left.ino === right.ino && left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

/** Normalized project-relative path of `buildFolder` when it lies strictly inside `root`, else undefined. */
export async function relativeBuildFolder(root: string, buildFolder: string | undefined): Promise<string | undefined> {
  if (!buildFolder) return undefined;
  const resolvedRoot = path.resolve(root);
  const resolvedBuild = path.resolve(buildFolder);
  const [realRoot, realBuild] = await Promise.all([
    realpath(root).catch(() => resolvedRoot),
    realpath(buildFolder).catch(() => undefined),
  ]);
  if (realBuild !== undefined) {
    return isInsidePath(realRoot, realBuild) ? normalizeProjectRelative(relativePath(realRoot, realBuild)) : undefined;
  }
  return isInsidePath(resolvedRoot, resolvedBuild) ? normalizeProjectRelative(relativePath(resolvedRoot, resolvedBuild)) : undefined;
}

async function scanPreviewSources(root: string, buildFolderRelative: string | undefined): Promise<Map<string, FileStamp>> {
  // Every file: a change past the first MAX_FILES would leave the old build playing.
  const [design, { files }] = await Promise.all([chosenDesign(root).catch(() => undefined), projectFiles(root, Infinity)]);
  const sources = new Map<string, FileStamp>();
  for (const file of files) {
    if (!isPreviewSourceFile(file.path, { design, buildFolder: buildFolderRelative })) continue;
    sources.set(relativeKey(file.path), { mtimeMs: Date.parse(file.modifiedAt), size: file.size });
  }
  return sources;
}

/** Settlement promise while an engine-managed web build is actively running for `root`, else undefined. */
export function activeBuild(root: string): Promise<void> | undefined {
  if (activeBuilds.size === 0) return undefined;
  return activeBuilds.get(canonicalRootSync(root));
}

/**
 * True when `normalizedPath` falls inside a tracked build output folder or currently matches a file written, deleted,
 * or transiently created-and-removed by our own recent web build (self-cleaning once the file changes again or the
 * deleted/transient suppression window expires).
 */
export function isBuildWrite(root: string, normalizedPath: string): boolean {
  if (buildStates.size === 0) return false;
  const state = buildStates.get(canonicalRootSync(root));
  if (!state) return false;
  if (state.buildFolderLower) {
    const normalizedLower = normalizeProjectRelative(normalizedPath).toLowerCase();
    if (normalizedLower === state.buildFolderLower || normalizedLower.startsWith(`${state.buildFolderLower}/`)) {
      return true;
    }
  }
  const fileKey = relativeKey(normalizedPath);
  const expected = state.suppressedWrites.get(fileKey);
  const deletedUntil = state.suppressedDeleted.get(fileKey);
  const now = Date.now();
  const current = readBuiltStamp(path.join(root, normalizedPath));
  if (!current) {
    if (expected) state.suppressedWrites.delete(fileKey);
    if (deletedUntil !== undefined) {
      if (now <= deletedUntil) return true;
      state.suppressedDeleted.delete(fileKey);
    }
    // Keep `presentFiles` intact across repeated checks (e.g. `onEvent` + debounce timer) so a genuine deletion
    // inside the transient grace window is never mistaken for a transient build file on the second check.
    return now <= state.transientUntil && !state.presentFiles.has(fileKey);
  }
  if (deletedUntil !== undefined) state.suppressedDeleted.delete(fileKey);
  state.presentFiles.add(fileKey);
  if (expected && sameBuiltStamp(current, expected)) return true;
  if (expected) state.suppressedWrites.delete(fileKey);
  return false;
}

/** Drops cached build freshness and write-suppression state for `root` (e.g. on project rename or removal). */
export function clearBuildState(root: string): void {
  if (buildStates.size === 0) return;
  buildStates.delete(canonicalRootSync(root));
}

async function checkWebBuildFresh(
  root: string,
  build: Pick<WebBuild, "folder">,
): Promise<{ fresh: boolean; sources?: Map<string, FileStamp> }> {
  // Whole milliseconds, as modifiedAt has them: a time set with utimes can come back as 556.999 for 557.
  const built = await stat(path.join(build.folder, "index.html")).catch(() => undefined);
  if (!built) return { fresh: false };
  const [key, folderKey, inside] = await Promise.all([
    canonicalRoot(root),
    canonicalRoot(build.folder),
    relativeBuildFolder(root, build.folder),
  ]);
  const sources = await scanPreviewSources(root, inside);
  const state = buildStates.get(key);
  const failed = state?.failedBuild;
  if (failed && failed.folder === folderKey) {
    if (failed.builtMtimeMs === Math.trunc(built.mtimeMs) && failed.builtSize === built.size) {
      // A previous engine build failed/cancelled leaving this exact output on disk (e.g. a partial index.html
      // written before erroring); never let the mtime fallback treat it as a fresh build.
      return { fresh: false, sources };
    }
    // An external build replaced `<folder>/index.html`; clear the failed marker and evaluate normally.
    state.failedBuild = undefined;
  }
  const last = state?.lastBuild;
  if (last && last.folder === folderKey) {
    if (Math.trunc(built.mtimeMs) === last.builtMtimeMs && built.size === last.builtSize) {
      // Exact match against the last build we ran: tolerates build outputs written outside build.folder
      // (such as root index.html) and idempotent builds that skip rewriting dist/index.html, while catching
      // source additions, edits, deletions, and timestamp rollbacks (git checkout / undo).
      if (sources.size !== last.files.size) return { fresh: false, sources };
      for (const [fileKey, stamp] of sources) {
        const recorded = last.files.get(fileKey);
        if (!recorded || recorded.mtimeMs !== stamp.mtimeMs || recorded.size !== stamp.size) {
          return { fresh: false, sources };
        }
      }
      for (const [fileKey, builtStamp] of last.writtenFiles) {
        const current = readBuiltStamp(path.join(root, fileKey));
        if (!current || !sameBuiltStamp(current, builtStamp)) return { fresh: false, sources };
      }
      return { fresh: true, sources };
    }
    // `<folder>/index.html` was replaced externally; drop the stale build record and fall back to mtime.
    state.lastBuild = undefined;
  }
  const builtAt = Math.ceil(built.mtimeMs);
  for (const stamp of sources.values()) {
    if (stamp.mtimeMs > builtAt) return { fresh: false, sources };
  }
  return { fresh: true, sources };
}

/** True when the build is there and no preview/build source file changed after it (non-game docs, dot-folders, and caches don't count). */
export async function webBuildFresh(root: string, build: Pick<WebBuild, "folder">): Promise<boolean> {
  return (await checkWebBuildFresh(root, build)).fresh;
}

async function runTrackedBuild<T>(
  root: string,
  beforeHint: Map<string, FileStamp> | undefined,
  initialBuildFolder: string | undefined,
  execute: () => Promise<{ result: T; folder: string }>,
): Promise<T> {
  const [key, initialInside] = await Promise.all([canonicalRoot(root), relativeBuildFolder(root, initialBuildFolder)]);
  const before = beforeHint ?? (await scanPreviewSources(root, initialInside));
  const initialState = touchBuildState(key);
  if (initialInside) initialState.buildFolderLower = initialInside.toLowerCase();
  const startedAt = Math.trunc(Date.now());
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  activeBuilds.set(key, settled);
  let builtFolderPath = initialBuildFolder;
  let succeeded = false;
  try {
    const outcome = await execute();
    builtFolderPath = outcome.folder;
    succeeded = true;
    return outcome.result;
  } finally {
    try {
      const finalInside = await relativeBuildFolder(root, builtFolderPath);
      const after = await scanPreviewSources(root, finalInside);
      const state = touchBuildState(key);
      if (finalInside) state.buildFolderLower = finalInside.toLowerCase();
      const now = Date.now();
      for (const [fileKey, until] of state.suppressedDeleted) {
        if (until <= now) state.suppressedDeleted.delete(fileKey);
      }
      // Prune stale suppressedWrites entries whose on-disk state already moved on.
      for (const [fileKey, stamp] of state.suppressedWrites) {
        const current = after.get(fileKey);
        if (!current || current.mtimeMs !== stamp.mtimeMs || current.size !== stamp.size) {
          state.suppressedWrites.delete(fileKey);
        }
      }
      // Record files created, modified, or rewritten during this build (including on failure/cancel so partial
      // writes such as package-lock.json never trigger an infinite preview-reload retry loop). Capture inode and
      // ctimeMs so subsequent same-size, preserved-mtime replacements (e.g. `mv`) are still detected as edits.
      const writtenInThisBuild = new Map<string, BuiltFileStamp>();
      for (const [fileKey, stamp] of after) {
        const prev = before.get(fileKey);
        if (!prev || prev.mtimeMs !== stamp.mtimeMs || prev.size !== stamp.size || stamp.mtimeMs >= startedAt) {
          const builtStamp = readBuiltStamp(path.join(root, fileKey));
          if (builtStamp) {
            writtenInThisBuild.set(fileKey, builtStamp);
            state.suppressedWrites.set(fileKey, builtStamp);
            state.suppressedDeleted.delete(fileKey);
          }
        }
      }
      for (const fileKey of before.keys()) {
        if (!after.has(fileKey)) {
          state.suppressedWrites.delete(fileKey);
          state.suppressedDeleted.set(fileKey, now + DELETED_SUPPRESS_MS);
        }
      }
      state.presentFiles = new Set(after.keys());
      state.transientUntil = now + DELETED_SUPPRESS_MS;
      const builtInfo = builtFolderPath ? await stat(path.join(builtFolderPath, "index.html")).catch(() => undefined) : undefined;
      if (succeeded && builtFolderPath && builtInfo) {
        state.failedBuild = undefined;
        state.lastBuild = {
          folder: await canonicalRoot(builtFolderPath),
          builtMtimeMs: Math.trunc(builtInfo.mtimeMs),
          builtSize: builtInfo.size,
          files: after,
          writtenFiles: writtenInThisBuild,
        };
      } else {
        state.lastBuild = undefined;
        state.failedBuild = builtFolderPath
          ? {
              folder: await canonicalRoot(builtFolderPath),
              ...(builtInfo ? { builtMtimeMs: Math.trunc(builtInfo.mtimeMs), builtSize: builtInfo.size } : {}),
            }
          : undefined;
      }
    } catch {
      // Never mask the build result or error if post-build bookkeeping fails.
    } finally {
      if (activeBuilds.get(key) === settled) activeBuilds.delete(key);
      settle();
    }
  }
}

/** Builds the project's web build when it is stale; returns it, or undefined for a game that plays from its folder. */
async function ensureWebBuild(
  home: string,
  catalog: EntryCatalog,
  root: string,
  context: CallContext,
  snapshot: PluginSnapshot | undefined,
  onBuild?: () => void,
): Promise<WebBuild | undefined> {
  const build = await webBuildOf(home, catalog, root, snapshot);
  if (!build) return undefined;
  const check = await checkWebBuildFresh(root, build);
  if (check.fresh) return build;
  const entry = catalog.get(build.entry);
  if (!entry) throw new EngineError("unavailable", `This game is built by the ${build.plugin} plugin, which didn't load. omg plugin list says why.`);
  onBuild?.();
  return runTrackedBuild(root, check.sources, build.folder, async () => {
    context.progress(`Building: ${build.command}`);
    await entry.run({}, { ...context, cwd: root });
    if (!existsSync(path.join(build.folder, "index.html"))) throw new EngineError("failed", `${build.command} finished without ${relativePath(root, build.folder)}/index.html.`);
    return { result: build, folder: build.folder };
  });
}

type PlayableBuild = { folder: string; plugin?: true; web?: WebBuild } | undefined;

interface InFlightBuild {
  promise: Promise<PlayableBuild>;
  rebuild: boolean;
  install: boolean;
  installing: boolean;
  controller: AbortController;
  waiters: Set<CallContext["progress"]>;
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
  const report: CallContext["progress"] = (message, detail) => context.progress(message, detail);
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
  options: { rebuild?: boolean; install?: boolean; plugins?: PluginSnapshot },
  onBuild?: () => void,
): Promise<PlayableBuild> {
  const plugin = await ensureWebBuild(home, catalog, root, context, options.plugins, onBuild);
  if (plugin) return { folder: plugin.folder, plugin: true, web: plugin };
  const built = await builtFolder(root);
  if (!built) return undefined;
  let beforeSources: Map<string, FileStamp> | undefined;
  if (!options.rebuild && !hasPendingInstall(root)) {
    const check = await checkWebBuildFresh(root, built);
    if (check.fresh) return built;
    beforeSources = check.sources;
  }
  onBuild?.();
  return runTrackedBuild(root, beforeSources, built.folder, async () => {
    await buildGame(root, context.signal, { install: options.install ?? true, progress: context.progress });
    const after = await builtFolder(root);
    if (!after || !existsSync(path.join(after.folder, "index.html"))) throw new EngineError("failed", `${built.build} finished without an index.html in dist/, build/ or out/.`);
    return { result: after, folder: after.folder };
  });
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
  options: { rebuild?: boolean; install?: boolean; plugins?: PluginSnapshot } = {},
): Promise<PlayableBuild> {
  if (context.signal.aborted) throw new EngineError("cancelled", "Build cancelled");
  const key = await canonicalRoot(root);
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
