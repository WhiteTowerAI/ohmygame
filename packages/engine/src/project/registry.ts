// The projects this engine has seen: made with `omg new`/`init`, or worked in
// with a project command. Kept in <home>/projects.json; a project's own files
// stay in its folder, so a folder moved away is only marked missing.
import { existsSync, statSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { ASSETS_FILE, CANVAS_FOLDER, IO_CONCURRENCY, readAssets, readBoard, readIndex } from "../canvas/store.ts";
import { mapConcurrent } from "../core/files.ts";
import { isInsidePath } from "../core/relative.ts";
import { parseJson, parseStored, replaceFile } from "../core/stored.ts";
import { iconOf, MANIFEST, words, type Words } from "../plugins/manifest.ts";
import { readSkill } from "../skills/library.ts";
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
}

export interface ProjectSkillInfo {
  name: string;
  description?: string;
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

interface CachedSkillInfo {
  folderSig: string;
  collectionKey: string;
  skillSigs: string;
  value?: ProjectSkillInfo;
}

const MAX_SKILL_INFO_CACHE = 200;
const skillInfoCache = new Map<string, CachedSkillInfo>();

function cacheSkillInfo(key: string, entry: CachedSkillInfo): void {
  skillInfoCache.delete(key);
  skillInfoCache.set(key, entry);
  while (skillInfoCache.size > MAX_SKILL_INFO_CACHE) {
    const oldest = skillInfoCache.keys().next().value;
    if (oldest === undefined) break;
    skillInfoCache.delete(oldest);
  }
}

function statSigSync(file: string): string {
  try {
    const info = statSync(file, { bigint: true });
    return `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch {
    return "";
  }
}

export function readSkillInfo(skillFolder: string, settings?: Record<string, unknown>): ProjectSkillInfo | undefined {
  const key = path.resolve(skillFolder);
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
  const collectionKey = hasCollection ? JSON.stringify(collection) : "";
  const folderSig = statSigSync(key);
  const dirs = discoverSkillDirs(key);
  const skillSigs = dirs.map((dir) => `${dir}=${statSigSync(path.join(dir, "SKILL.md"))}`).join("|");
  const cached = skillInfoCache.get(key);
  if (cached && cached.folderSig === folderSig && cached.collectionKey === collectionKey && cached.skillSigs === skillSigs) {
    cacheSkillInfo(key, cached);
    return cached.value;
  }
  const found = dirs.map((dir) => {
    const read = readSkill(dir);
    return { name: read?.name || path.basename(dir), description: read?.description || "" };
  });
  if (!found.length && !hasCollection) {
    cacheSkillInfo(key, { folderSig, collectionKey, skillSigs });
    return undefined;
  }
  const primary = found[0];
  const value: ProjectSkillInfo = {
    name: (found.length > 1 && collection?.title) || primary?.name || path.basename(key),
    ...((found.length > 1 && collection?.description) || primary?.description ? { description: (found.length > 1 && collection?.description) || primary?.description } : {}),
    skills: found.map((each) => each.name),
    ...(hasCollection ? { collection } : {}),
  };
  cacheSkillInfo(key, { folderSig, collectionKey, skillSigs, value });
  return value;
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

  readonly #file: string;
  #records: Map<string, ProjectRecord> | undefined;
  #loading: Promise<Map<string, ProjectRecord>> | undefined;
  /** The file is there but this version can't read it: never write over it. */
  #unreadable = false;
  #writing: Promise<void> = Promise.resolve();

  constructor(home: string) {
    this.#file = path.join(home, FILE);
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

  /** Notes that `root` was made or used now. */
  async record(root: string, options: { force?: boolean } = {}): Promise<void> {
    const settings = await readProjectSettings(root);
    if (isSandboxProject(settings)) return;
    const records = await this.#load();
    const now = new Date();
    const known = records.get(root);
    const plugin = (await chosenPlugin(root, settings)) ? (true as const) : undefined;
    const skill = !plugin && (await chosenSkill(root, settings)) ? (true as const) : undefined;
    if (known && !options.force && known.plugin === plugin && known.skill === skill && now.getTime() - Date.parse(known.lastUsedAt) < TOUCH_EVERY_MS) return;
    records.set(root, { root, addedAt: known?.addedAt ?? now.toISOString(), lastUsedAt: now.toISOString(), ...(plugin ? { plugin } : {}), ...(skill ? { skill } : {}) });
    await this.#save(records);
  }

  /** Set when projects.json couldn't be read: changes are kept in memory only. */
  get unreadable(): boolean {
    return this.#unreadable;
  }

  /** Raw registered project records, newest use first, without inspecting project directories. */
  async records(): Promise<ProjectRecord[]> {
    return [...(await this.#load()).values()].sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
  }

  /** Newest use first. Pass `{ visuals: false }` to skip covers, icons, symbols, and studio metadata when only identity/kind is needed. */
  async list(options?: { visuals?: boolean }): Promise<ProjectListing[]> {
    const visuals = options?.visuals ?? true;
    const records = await this.records();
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
        !visuals || missing
          ? undefined
          : ((await chosenCover(record.root, settings)) ?? (kind !== "game" ? undefined : ((await latestShot(record.root)) ?? (await latestCanvasCover(record.root)))));
      const icon = !visuals || missing ? undefined : await chosenIcon(record.root, settings);
      const [coverVersion, iconVersion] = !visuals
        ? [undefined, undefined]
        : icon && icon === cover
          ? await pictureVersion(cover).then((version) => [version, version] as const)
          : await Promise.all([pictureVersion(cover), pictureVersion(icon)]);
      const symbol = !visuals || missing ? undefined : await chosenSymbol(record.root, settings);
      const pluginInfo = visuals && pluginFolder ? await readPluginInfo(pluginFolder) : undefined;
      const skillInfo = visuals && skillFolder ? readSkillInfo(skillFolder, settings) : undefined;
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
    return (await this.#load()).has(root);
  }

  /** Takes `root` off the list; its folder isn't touched. */
  async forget(root: string): Promise<void> {
    const records = await this.#load();
    if (records.delete(root)) await this.#save(records);
  }

  /** The project's folder is now `to`: same project, used now. */
  async move(from: string, to: string): Promise<void> {
    const records = await this.#load();
    const known = records.get(from);
    records.delete(from);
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
    if (gone.length) await this.#save(records);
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
  dirs: string[];
  dirSigs?: string;
  winner?: { full: string; sig: string };
}

const MAX_CANVAS_COVER_CACHE = 128;
const canvasCoverCache = new Map<string, CachedCanvasCandidates>();

async function fileSig(file: string): Promise<string | undefined> {
  const info = await stat(file, { bigint: true }).catch(() => undefined);
  return info?.isFile() ? `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}` : undefined;
}

async function dirSig(dir: string): Promise<string> {
  const info = await stat(dir, { bigint: true }).catch(() => undefined);
  return info?.isDirectory() ? `${info.ino}:${info.mtimeNs}:${info.ctimeNs}` : "";
}

async function dirsSignature(dirs: readonly string[]): Promise<string> {
  if (!dirs.length) return "";
  const sigs = await mapConcurrent(dirs, IO_CONCURRENCY, async (dir) => `${dir}=${await dirSig(dir)}`);
  return sigs.join("|");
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

  let entry: CachedCanvasCandidates | undefined;
  const cached = canvasCoverCache.get(root);
  if (cached && cached.indexSig === indexSig && cached.assetsSig === assetsSig) {
    const currentBoardsSig = await boardsSignature(root, cached.boardIds);
    if (currentBoardsSig === cached.boardsSig) {
      cacheCanvasCandidates(root, cached);
      entry = cached;
      if (cached.dirSigs !== undefined) {
        const [currentDirsSig, winnerSig] = await Promise.all([
          dirsSignature(cached.dirs),
          cached.winner ? fileSig(cached.winner.full) : Promise.resolve(undefined),
        ]);
        if (currentDirsSig === cached.dirSigs && (!cached.winner || winnerSig === cached.winner.sig)) {
          return cached.winner?.full;
        }
      }
    }
  }

  if (!entry) {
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
    const boardIds = index.boards.map((boardEntry) => boardEntry.id);
    // Capture board stats before reading so a concurrent atomic write can never pair a new signature with stale contents.
    const boardsSig = await boardsSignature(root, boardIds);
    const boards = await mapConcurrent(index.boards, IO_CONCURRENCY, (boardEntry) => readBoard(root, boardEntry.id).catch(() => undefined));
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
    const candidateList: CachedCanvasCandidates["candidates"] = [];
    const dirSet = new Set<string>();
    for (const [assetId, rank] of orderedIds.entries()) {
      const assetPath = assets[assetId]?.path;
      if (typeof assetPath !== "string" || !COVER_IMAGE.test(assetPath)) continue;
      const full = path.resolve(root, assetPath);
      if (!isInsidePath(root, full)) continue;
      const dir = path.dirname(full);
      dirSet.add(dir);
      candidateList.push({ full, dir, name: path.basename(full), rank });
    }
    entry = { indexSig, assetsSig, boardsSig, boardIds, candidates: candidateList, dirs: [...dirSet] };
    cacheCanvasCandidates(root, entry);
  }

  const candidateList = entry.candidates;
  if (!candidateList.length) {
    entry.dirSigs = "";
    entry.winner = undefined;
    return undefined;
  }
  const [dirSigs, realRoot] = await Promise.all([
    dirsSignature(entry.dirs),
    realpath(root).catch(() => path.resolve(root)),
  ]);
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
    const info = await lstat(full, { bigint: true }).catch(() => undefined);
    if (!info) return undefined;
    if (info.isSymbolicLink()) {
      const real = await realpath(full).catch(() => undefined);
      if (!real || !isInsidePath(realRoot, real)) return undefined;
      const target = await stat(real, { bigint: true }).catch(() => undefined);
      return target?.isFile() ? { full, mtimeMs: Number(target.mtimeMs), rank, sig: `${target.ino}:${target.size}:${target.mtimeNs}:${target.ctimeNs}` } : undefined;
    }
    if (!info.isFile()) return undefined;
    const realDir = await realDirOf(dir);
    if (!realDir || !isInsidePath(realRoot, path.join(realDir, name))) return undefined;
    return { full, mtimeMs: Number(info.mtimeMs), rank, sig: `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}` };
  });
  let best: { full: string; mtimeMs: number; rank: number; sig: string } | undefined;
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (!best || candidate.mtimeMs > best.mtimeMs || (candidate.mtimeMs === best.mtimeMs && candidate.rank > best.rank)) {
      best = candidate;
    }
  }
  entry.dirSigs = dirSigs;
  entry.winner = best ? { full: best.full, sig: best.sig } : undefined;
  return best?.full;
}
