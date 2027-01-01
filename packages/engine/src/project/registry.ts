// The projects this engine has seen: made with `omg new`/`init`, or worked in
// with a project command. Kept in <home>/projects.json; a project's own files
// stay in its folder, so a folder moved away is only marked missing.
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ProjectsChangedEvent } from "@omg/protocol";
import { ASSETS_FILE, CANVAS_FOLDER, IO_CONCURRENCY, readAssets, readBoard, readIndex } from "../canvas/store.ts";
import { mapConcurrent } from "../core/files.ts";
import { isInsidePath, relativePath, samePath } from "../core/relative.ts";
import { parseJson, parseStored, replaceFile } from "../core/stored.ts";
import { iconOf, MANIFEST, words, type Words } from "../plugins/manifest.ts";
import { parsePluginState } from "../plugins/store.ts";
import { findLocalCover, readSkill } from "../skills/library.ts";
import { discoverSkillDirs } from "../skills/scaffold.ts";
import { chosenCover, chosenIcon, chosenPlugin, chosenSkill, chosenSymbol, chosenTitle, COVER_IMAGE, isSandboxProject, PROJECT_FILE, readProjectSettings } from "./paths.ts";

export type ProjectKind = "game" | "plugin" | "skill";

export interface ProjectRecord {
  root: string;
  addedAt: string;
  lastUsedAt: string;
  /** Remembered from ohmygame.json so a moved or missing plugin project stays classified as a plugin project. */
  plugin?: true;
  /** Remembered from ohmygame.json so a moved or missing Skill Studio stays classified as a skill project. */
  skill?: true;
}

export interface ProjectPluginInfo {
  name: string;
  displayName?: Words;
  description?: Words;
  icon?: string;
  /** Current dev-link scope for this Plugin Studio (`global`, `studio`, or `none`). */
  linkScope?: "global" | "studio" | "none";
  /** True when this Plugin Studio is globally linked and currently disabled. */
  disabled?: boolean;
}

export interface ProjectSkillInfo {
  name: string;
  /** Canonical slug used to derive a stable monogram hue across locales and duplicate starter drafts. */
  slug?: string;
  displayName?: Record<string, string>;
  description?: string;
  summary?: Record<string, string>;
  categories?: string[];
  /** Project-relative path to a local root `cover.*` image when present. */
  cover?: string;
  /** Revision token (`<mtimeMs>-<bytes>`) for `cover`. */
  coverVersion?: string;
  skills: string[];
  collection?: { repository?: string; title?: string; description?: string };
}

export interface ProjectListing extends ProjectRecord {
  name: string;
  /** Workspace kind: game project, plugin studio, or skill studio. */
  kind: ProjectKind;
  /** Human-facing display title stored in ohmygame.json (`omg project title`), decoupled from the folder name. */
  title?: string;
  /** The folder or its ohmygame.json is gone. */
  missing: boolean;
  /** The picture ohmygame.json names (`omg project cover`), else the last screenshot of the latest playtest, else the most recent image on its canvas. */
  cover?: string;
  /** Revision token (`<mtimeMs>-<bytes>`) for `cover`, matching `/v1/files`'s `?v=` immutable cache check. */
  coverVersion?: string;
  /** The picture ohmygame.json names as its icon (`omg project icon`); the sidebar shows it before the cover. */
  icon?: string;
  /** Revision token (`<mtimeMs>-<bytes>`) for `icon`, matching `/v1/files`'s `?v=` immutable cache check. */
  iconVersion?: string;
  /** The library icon and background it chose (`omg project icon --symbol`), shown where it has no picture. */
  symbol?: { icon?: string; tone?: number };
  /** It makes a plugin: its ohmygame.json names the plugin's folder (a plugin project, `omg new --kind plugin`). */
  plugin?: true;
  /** Metadata read from the plugin project's `omg-plugin.json` so rails and Plugins › Mine show its name and icon even when unlinked. */
  pluginInfo?: ProjectPluginInfo;
  /** It authors Agent Skills: its ohmygame.json names its skills folder (a Skill Studio, `omg new --kind skill`). */
  skill?: true;
  /** Metadata read from the Skill Studio's `skills/` folder so rails and Skills › Mine show its name, count, and description even when unlinked. */
  skillInfo?: ProjectSkillInfo;
}

interface CachedPluginInfo {
  manifestMtimeMs: number;
  iconPath?: string;
  iconMtimeMs?: number;
  value?: ProjectPluginInfo;
}

const MAX_PLUGIN_INFO_CACHE = 200;
const pluginInfoCache = new Map<string, CachedPluginInfo>();

function cachePluginInfo(key: string, entry: CachedPluginInfo): void {
  pluginInfoCache.delete(key);
  pluginInfoCache.set(key, entry);
  while (pluginInfoCache.size > MAX_PLUGIN_INFO_CACHE) {
    const oldest = pluginInfoCache.keys().next().value;
    if (oldest === undefined) break;
    pluginInfoCache.delete(oldest);
  }
}

export async function readPluginInfo(pluginFolder: string): Promise<ProjectPluginInfo | undefined> {
  const key = path.resolve(pluginFolder);
  const manifestFile = path.join(key, MANIFEST);
  const manifestStat = await stat(manifestFile).catch(() => undefined);
  if (!manifestStat?.isFile()) {
    pluginInfoCache.delete(key);
    return undefined;
  }
  const cached = pluginInfoCache.get(key);
  if (cached && cached.manifestMtimeMs === manifestStat.mtimeMs) {
    if (!cached.iconPath) return cached.value;
    const iconStat = await stat(path.resolve(key, cached.iconPath)).catch(() => undefined);
    if ((iconStat?.isFile() ? iconStat.mtimeMs : undefined) === cached.iconMtimeMs) return cached.value;
  }
  let raw: Record<string, unknown> | undefined;
  try {
    const parsed = parseJson(await readFile(manifestFile, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>;
  } catch {
    // Broken JSON mid-edit simply omits pluginInfo until valid again.
  }
  if (!raw) {
    cachePluginInfo(key, { manifestMtimeMs: manifestStat.mtimeMs });
    return undefined;
  }
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 60) : path.basename(key);
  const displayName = words(raw.displayName, 60);
  const description = words(raw.description, 500);
  const iconPath = typeof raw.icon === "string" && raw.icon.trim() ? raw.icon.trim() : undefined;
  const iconStat = iconPath ? await stat(path.resolve(key, iconPath)).catch(() => undefined) : undefined;
  const icon = iconPath ? await iconOf(key, { icon: iconPath }) : undefined;
  const value: ProjectPluginInfo = {
    name,
    ...(displayName ? { displayName } : {}),
    ...(description ? { description } : {}),
    ...(icon ? { icon } : {}),
  };
  cachePluginInfo(key, {
    manifestMtimeMs: manifestStat.mtimeMs,
    ...(iconPath ? { iconPath, iconMtimeMs: iconStat?.isFile() ? iconStat.mtimeMs : undefined } : {}),
    value,
  });
  return value;
}

export function readSkillInfo(root: string, skillFolder: string, settings?: Record<string, unknown>): ProjectSkillInfo | undefined {
  const dirs = discoverSkillDirs(skillFolder);
  const found = dirs.map((dir) => {
    const read = readSkill(dir);
    return {
      dir,
      name: read?.name || path.basename(dir),
      displayName: read?.displayName,
      description: read?.description || "",
      summary: read?.summary,
      categories: read?.categories,
    };
  });
  const rawCol = settings?.collection;
  const collection =
    rawCol && typeof rawCol === "object" && !Array.isArray(rawCol)
      ? {
          ...(typeof (rawCol as { repository?: unknown }).repository === "string" && (rawCol as { repository: string }).repository.trim() ? { repository: (rawCol as { repository: string }).repository.trim() } : {}),
          ...(typeof (rawCol as { title?: unknown }).title === "string" && (rawCol as { title: string }).title.trim() ? { title: (rawCol as { title: string }).title.trim() } : {}),
          ...(typeof (rawCol as { description?: unknown }).description === "string" && (rawCol as { description: string }).description.trim() ? { description: (rawCol as { description: string }).description.trim() } : {}),
        }
      : undefined;
  const hasCollection = Boolean(collection && Object.keys(collection).length);
  if (!found.length && !hasCollection) return undefined;
  const primary = found[0];
  const folderName = path.basename(root);
  const isCollection = found.length > 1;
  const categories = [...new Set(found.flatMap((each) => each.categories ?? []))];
  const rootCover = findLocalCover(root);
  const primaryCover = !(isCollection && rootCover) && primary ? findLocalCover(primary.dir) : undefined;
  const pickedCover =
    (isCollection && rootCover ? { abs: path.join(root, rootCover.file), version: rootCover.version } : undefined) ??
    (primary && primaryCover ? { abs: path.join(primary.dir, primaryCover.file), version: primaryCover.version } : undefined) ??
    (rootCover ? { abs: path.join(root, rootCover.file), version: rootCover.version } : undefined);
  const cover = pickedCover ? relativePath(root, pickedCover.abs) : undefined;
  const coverVersion = pickedCover?.version;
  const canonicalSlug = isCollection
    ? collection?.repository || folderName
    : primary?.name && primary.name !== "my-skill"
      ? primary.name
      : folderName;
  return {
    name: (isCollection && collection?.title) || primary?.name || path.basename(skillFolder),
    slug: canonicalSlug,
    ...(!isCollection && primary?.displayName ? { displayName: primary.displayName } : {}),
    ...((isCollection && collection?.description) || primary?.description ? { description: (isCollection && collection?.description) || primary?.description } : {}),
    ...(!isCollection && primary?.summary ? { summary: primary.summary } : {}),
    ...(categories.length ? { categories } : {}),
    ...(cover ? { cover } : {}),
    ...(coverVersion ? { coverVersion } : {}),
    skills: found.map((each) => each.name),
    ...(hasCollection ? { collection } : {}),
  };
}

const FILE = "projects.json";
/** Use more often than this is not written down again. */
const TOUCH_EVERY_MS = 60_000;

const registries = new Map<string, ProjectRegistry>();

export class ProjectRegistry {
  /** One per home, so every part of the engine writes the same list. */
  static for(home: string): ProjectRegistry {
    const key = path.resolve(home);
    let registry = registries.get(key);
    if (!registry) registries.set(key, (registry = new ProjectRegistry(home)));
    return registry;
  }

  /** When the engine stops: a later engine in this process reads the file afresh. */
  static release(home: string): void {
    registries.delete(path.resolve(home));
  }

  readonly #home: string;
  readonly #file: string;
  #records: Map<string, ProjectRecord> | undefined;
  #loading: Promise<Map<string, ProjectRecord>> | undefined;
  /** The file is there but this version can't read it: never write over it. */
  #unreadable = false;
  #writing: Promise<void> = Promise.resolve();
  readonly #listeners = new Set<(event: ProjectsChangedEvent) => void>();

  constructor(home: string) {
    this.#home = home;
    this.#file = path.join(home, FILE);
  }

  /** Subscribes to project list membership changes (`added` / `removed`); returns an unsubscribe function. */
  onChange(listener: (event: ProjectsChangedEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  #notify(event: ProjectsChangedEvent): void {
    for (const listener of this.#listeners) listener(event);
  }

  #load(): Promise<Map<string, ProjectRecord>> {
    if (this.#records) return Promise.resolve(this.#records);
    if (this.#loading) return this.#loading;
    this.#loading = (async () => {
      const text = await readFile(this.#file, "utf8").catch(() => undefined);
      const { value: records, unreadable } = parseStored(text, [] as ProjectRecord[], (document) =>
        document.version === 1 && Array.isArray(document.projects) ? (document.projects as ProjectRecord[]) : undefined);
      this.#unreadable = Boolean(unreadable);
      this.#records = new Map(records.map((record) => [record.root, record]));
      return this.#records;
    })().finally(() => {
      this.#loading = undefined;
    });
    return this.#loading;
  }

  #save(records: Map<string, ProjectRecord>): Promise<void> {
    if (this.#unreadable) return Promise.resolve();
    const text = `${JSON.stringify({ version: 1, projects: [...records.values()] }, null, 2)}\n`;
    // One write at a time, each complete: written beside, then moved over.
    const write = this.#writing.then(async () => {
      await mkdir(path.dirname(this.#file), { recursive: true });
      const temporary = `${this.#file}.${process.pid}.tmp`;
      await writeFile(temporary, text, { mode: 0o600 });
      await replaceFile(temporary, this.#file);
    });
    // A failed write fails its caller, not every write after it.
    this.#writing = write.catch(() => {});
    return write;
  }

  /** Resolves when what was recorded is on disk. */
  flush(): Promise<void> {
    return this.#writing;
  }

  #keyOf(records: Map<string, ProjectRecord>, root: string): string | undefined {
    if (records.has(root)) return root;
    for (const key of records.keys()) {
      if (samePath(key, root)) return key;
    }
    return undefined;
  }

  /** Notes that `root` was made or used now. */
  async record(root: string, options: { force?: boolean } = {}): Promise<void> {
    const settings = await readProjectSettings(root);
    if (isSandboxProject(settings)) return;
    const plugin = (await chosenPlugin(root, settings)) ? (true as const) : undefined;
    const skill = !plugin && (await chosenSkill(root, settings)) ? (true as const) : undefined;
    const records = await this.#load();
    const now = new Date();
    const existingKey = this.#keyOf(records, root);
    const known = existingKey ? records.get(existingKey) : undefined;
    if (known && !options.force && known.plugin === plugin && known.skill === skill && now.getTime() - Date.parse(known.lastUsedAt) < TOUCH_EVERY_MS) return;
    const added = !known;
    if (existingKey && existingKey !== root) records.delete(existingKey);
    records.set(root, { root, addedAt: known?.addedAt ?? now.toISOString(), lastUsedAt: now.toISOString(), ...(plugin ? { plugin } : {}), ...(skill ? { skill } : {}) });
    await this.#save(records);
    if (added) this.#notify({ added: [root] });
  }

  /** Set when projects.json couldn't be read: changes are kept in memory only. */
  get unreadable(): boolean {
    return this.#unreadable;
  }

  /** Raw registered project records, newest use first, without inspecting project directories. */
  async records(): Promise<ProjectRecord[]> {
    return [...(await this.#load()).values()]
      .map((record) => ({ ...record }))
      .sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
  }

  /** Newest use first. Pass `{ visuals: false }` to skip covers, icons, symbols, and studio metadata when only identity/kind is needed. */
  async list(options?: { visuals?: boolean }): Promise<ProjectListing[]> {
    const visuals = options?.visuals ?? true;
    const records = await this.records();
    let pluginLinksPromise: Promise<ReturnType<typeof parsePluginState>["value"]["plugins"]> | undefined;
    const readPluginLinks = () =>
      (pluginLinksPromise ??= readFile(path.join(this.#home, "plugins.json"), "utf8")
        .catch(() => undefined)
        .then((raw) => parsePluginState(raw).value.plugins));
    return mapConcurrent(records, 8, async (record): Promise<ProjectListing> => {
      const missing = !(await stat(path.join(record.root, PROJECT_FILE)).then(
        (info) => info.isFile(),
        () => false,
      ));
      const settings = missing ? undefined : await readProjectSettings(record.root);
      const title = missing ? undefined : await chosenTitle(record.root, settings);
      const pluginFolder = missing ? undefined : await chosenPlugin(record.root, settings);
      const plugin = missing ? Boolean(record.plugin) : Boolean(pluginFolder);
      const skillFolder = missing || plugin ? undefined : await chosenSkill(record.root, settings);
      const skill = !plugin && (missing ? Boolean(record.skill) : Boolean(skillFolder));
      const kind: ProjectKind = plugin ? "plugin" : skill ? "skill" : "game";
      const cover =
        !visuals || missing || kind !== "game"
          ? undefined
          : ((await chosenCover(record.root, settings)) ?? (await latestShot(record.root)) ?? (await latestCanvasCover(record.root)));
      const icon = !visuals || missing || kind !== "game" ? undefined : await chosenIcon(record.root, settings);
      const [coverVersion, iconVersion] = !visuals
        ? [undefined, undefined]
        : icon && icon === cover
          ? await pictureVersion(cover).then((version) => [version, version] as const)
          : await Promise.all([pictureVersion(cover), pictureVersion(icon)]);
      const symbol = !visuals || missing || kind !== "game" ? undefined : await chosenSymbol(record.root, settings);
      let pluginInfo = visuals && pluginFolder ? await readPluginInfo(pluginFolder) : undefined;
      if (pluginInfo && pluginFolder) {
        const [pluginLinks, realPluginFolder] = await Promise.all([readPluginLinks(), realpath(pluginFolder).catch(() => pluginFolder)]);
        const byName = pluginLinks[pluginInfo.name];
        const linked =
          byName?.dev && samePath(byName.source, realPluginFolder)
            ? byName
            : Object.values(pluginLinks).find((entry) => entry.dev && samePath(entry.source, realPluginFolder));
        const linkScope = linked ? (linked.studio ? ("studio" as const) : ("global" as const)) : ("none" as const);
        const disabled = Boolean(linked && !linked.studio && linked.disabled);
        pluginInfo = { ...pluginInfo, linkScope, ...(disabled ? { disabled: true } : {}) };
      }
      const skillInfo = visuals && skillFolder ? readSkillInfo(record.root, skillFolder, settings) : undefined;
      return {
        ...record,
        name: path.basename(record.root),
        kind,
        ...(title ? { title } : {}),
        missing,
        ...(cover ? { cover } : {}),
        ...(coverVersion ? { coverVersion } : {}),
        ...(icon ? { icon } : {}),
        ...(iconVersion ? { iconVersion } : {}),
        ...(symbol ? { symbol } : {}),
        ...(plugin ? { plugin: true as const } : {}),
        ...(pluginInfo ? { pluginInfo } : {}),
        ...(skill ? { skill: true as const } : {}),
        ...(skillInfo ? { skillInfo } : {}),
      };
    });
  }

  /** Whether `root` is on the list. */
  async has(root: string): Promise<boolean> {
    return this.#keyOf(await this.#load(), root) !== undefined;
  }

  /** Takes `root` off the list; its folder isn't touched. */
  async forget(root: string): Promise<void> {
    const records = await this.#load();
    const key = this.#keyOf(records, root);
    if (key && records.delete(key)) {
      await this.#save(records);
      this.#notify({ removed: [key] });
    }
  }

  /** The project's folder is now `to`: same project, used now. */
  async move(from: string, to: string): Promise<void> {
    const records = await this.#load();
    const fromKey = this.#keyOf(records, from);
    const known = fromKey ? records.get(fromKey) : undefined;
    if (fromKey) records.delete(fromKey);
    const toKey = this.#keyOf(records, to);
    if (toKey && toKey !== to) records.delete(toKey);
    records.set(to, {
      root: to,
      addedAt: known?.addedAt ?? new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
      ...(known?.plugin ? { plugin: true as const } : {}),
      ...(known?.skill ? { skill: true as const } : {}),
    });
    await this.#save(records);
  }

  /** Forgets the projects whose folders are gone; returns how many. */
  async forgetMissing(): Promise<number> {
    const records = await this.#load();
    const gone = [...records.keys()].filter((root) => !existsSync(path.join(root, PROJECT_FILE)));
    for (const root of gone) records.delete(root);
    if (gone.length) {
      await this.#save(records);
      this.#notify({ removed: gone });
    }
    return gone.length;
  }
}

async function pictureVersion(file: string | undefined): Promise<string | undefined> {
  if (!file) return undefined;
  const info = await stat(file).catch(() => undefined);
  return info?.isFile() ? `${Math.trunc(info.mtimeMs)}-${info.size}` : undefined;
}

const PLAYTEST_SHOT = /^(\d+)(?:-p(\d+))?\.(jpe?g|png)$/i;

/** Filters and sorts playtest screenshot filenames (single-player and multiplayer, JPEG and legacy PNG) in capture order. */
export function sortPlaytestShots(files: readonly string[]): string[] {
  const parsed: { file: string; index: number; player: number }[] = [];
  for (const file of files) {
    const match = PLAYTEST_SHOT.exec(file);
    if (!match) continue;
    parsed.push({ file, index: Number(match[1]), player: match[2] ? Number(match[2]) : 0 });
  }
  parsed.sort((a, b) => a.index - b.index || a.player - b.player || a.file.localeCompare(b.file));
  return parsed.map((entry) => entry.file);
}

export async function latestShot(root: string): Promise<string | undefined> {
  const runs = path.join(root, ".ohmygame", "playtest");
  const names = (await readdir(runs).catch(() => [] as string[])).sort().reverse();
  for (const name of names) {
    const shots = sortPlaytestShots(await readdir(path.join(runs, name)).catch(() => [] as string[]));
    if (shots.length) return path.join(runs, name, shots.at(-1)!);
  }
  return undefined;
}

interface CachedCanvasCandidates {
  indexSig: string;
  assetsSig: string;
  boardsSig: string;
  boardIds: string[];
  candidates: { full: string; dir: string; name: string; rank: number }[];
}

const MAX_CANVAS_COVER_CACHE = 128;
const canvasCoverCache = new Map<string, CachedCanvasCandidates>();

async function fileSig(file: string): Promise<string | undefined> {
  const info = await stat(file, { bigint: true }).catch(() => undefined);
  return info?.isFile() ? `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}` : undefined;
}

async function boardsSignature(root: string, boardIds: readonly string[]): Promise<string> {
  const sigs = await mapConcurrent(boardIds, IO_CONCURRENCY, async (id) => `${id}=${(await fileSig(path.join(root, CANVAS_FOLDER, "boards", `${id}.json`))) ?? ""}`);
  return sigs.join("|");
}

function cacheCanvasCandidates(root: string, entry: CachedCanvasCandidates): void {
  canvasCoverCache.delete(root);
  canvasCoverCache.set(root, entry);
  while (canvasCoverCache.size > MAX_CANVAS_COVER_CACHE) {
    const oldest = canvasCoverCache.keys().next().value;
    if (oldest === undefined) break;
    canvasCoverCache.delete(oldest);
  }
}

/**
 * Falls back to the most recent existing image asset referenced on a project's canvas boards when no explicit cover
 * or playtest screenshot exists (so Asset Canvas cards show real visuals on Home & Projects).
 * Caches parsed board/asset candidate lists by file mtime+size and deduplicates parent directory `realpath` lookups.
 */
export async function latestCanvasCover(root: string): Promise<string | undefined> {
  const [indexSig, assetsSig] = await Promise.all([
    fileSig(path.join(root, CANVAS_FOLDER, "index.json")),
    fileSig(path.join(root, ASSETS_FILE)),
  ]);
  if (!indexSig || !assetsSig) {
    canvasCoverCache.delete(root);
    return undefined;
  }

  let candidateList: CachedCanvasCandidates["candidates"] | undefined;
  const cached = canvasCoverCache.get(root);
  if (cached && cached.indexSig === indexSig && cached.assetsSig === assetsSig) {
    const currentBoardsSig = await boardsSignature(root, cached.boardIds);
    if (currentBoardsSig === cached.boardsSig) {
      cacheCanvasCandidates(root, cached);
      candidateList = cached.candidates;
    }
  }

  if (!candidateList) {
    const index = await readIndex(root).catch(() => undefined);
    if (!index?.boards.length) {
      canvasCoverCache.delete(root);
      return undefined;
    }
    const assets = await readAssets(root).catch(() => undefined);
    if (!assets) {
      canvasCoverCache.delete(root);
      return undefined;
    }
    const boardIds = index.boards.map((entry) => entry.id);
    // Capture board stats before reading so a concurrent atomic write can never pair a new signature with stale contents.
    const boardsSig = await boardsSignature(root, boardIds);
    const boards = await mapConcurrent(index.boards, IO_CONCURRENCY, (entry) => readBoard(root, entry.id).catch(() => undefined));
    const orderedIds = new Map<string, number>();
    let order = 0;
    for (const board of boards) {
      if (!board) continue;
      for (const node of board.nodes) {
        if (node.type !== "image" && node.type !== "asset") continue;
        const assetId = typeof node.data?.assetId === "string" ? node.data.assetId : undefined;
        if (!assetId) continue;
        orderedIds.set(assetId, ++order);
      }
    }
    candidateList = [];
    for (const [assetId, rank] of orderedIds.entries()) {
      const assetPath = assets[assetId]?.path;
      if (typeof assetPath !== "string" || !COVER_IMAGE.test(assetPath)) continue;
      const full = path.resolve(root, assetPath);
      if (!isInsidePath(root, full)) continue;
      candidateList.push({ full, dir: path.dirname(full), name: path.basename(full), rank });
    }
    cacheCanvasCandidates(root, { indexSig, assetsSig, boardsSig, boardIds, candidates: candidateList });
  }

  if (!candidateList.length) return undefined;
  const realRoot = await realpath(root).catch(() => path.resolve(root));
  const realDirs = new Map<string, Promise<string | undefined>>();
  const realDirOf = (dir: string) => {
    let pending = realDirs.get(dir);
    if (!pending) {
      pending = realpath(dir).catch(() => undefined);
      realDirs.set(dir, pending);
    }
    return pending;
  };
  const candidates = await mapConcurrent(candidateList, IO_CONCURRENCY, async ({ full, dir, name, rank }) => {
    const info = await lstat(full).catch(() => undefined);
    if (!info) return undefined;
    if (info.isSymbolicLink()) {
      const real = await realpath(full).catch(() => undefined);
      if (!real || !isInsidePath(realRoot, real)) return undefined;
      const target = await stat(real).catch(() => undefined);
      return target?.isFile() ? { full, mtimeMs: target.mtimeMs, rank } : undefined;
    }
    if (!info.isFile()) return undefined;
    const realDir = await realDirOf(dir);
    if (!realDir || !isInsidePath(realRoot, path.join(realDir, name))) return undefined;
    return { full, mtimeMs: info.mtimeMs, rank };
  });
  let best: { full: string; mtimeMs: number; rank: number } | undefined;
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (!best || candidate.mtimeMs > best.mtimeMs || (candidate.mtimeMs === best.mtimeMs && candidate.rank > best.rank)) {
      best = candidate;
    }
  }
  return best?.full;
}
