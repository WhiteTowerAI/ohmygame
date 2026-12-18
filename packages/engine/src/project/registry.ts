// The projects this engine has seen: made with `omg new`/`init`, or worked in
// with a project command. Kept in <home>/projects.json; a project's own files
// stay in its folder, so a folder moved away is only marked missing.
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseJson, parseStored, replaceFile } from "../core/stored.ts";
import { iconOf, MANIFEST, words, type Words } from "../plugins/manifest.ts";
import { chosenCover, chosenIcon, chosenPlugin, chosenSymbol, chosenTitle, PROJECT_FILE, readProjectSettings } from "./paths.ts";

export interface ProjectRecord {
  root: string;
  addedAt: string;
  lastUsedAt: string;
  /** Remembered from ohmygame.json so a moved or missing plugin project stays classified as a plugin project. */
  plugin?: true;
}

export interface ProjectPluginInfo {
  name: string;
  displayName?: Words;
  description?: Words;
  icon?: string;
}

export interface ProjectListing extends ProjectRecord {
  name: string;
  /** Human-facing display title stored in ohmygame.json (`omg project title`), decoupled from the folder name. */
  title?: string;
  /** The folder or its ohmygame.json is gone. */
  missing: boolean;
  /** The picture ohmygame.json names (`omg project cover`), else the last screenshot of the latest playtest. */
  cover?: string;
  /** The picture ohmygame.json names as its icon (`omg project icon`); the sidebar shows it before the cover. */
  icon?: string;
  /** The library icon and background it chose (`omg project icon --symbol`), shown where it has no picture. */
  symbol?: { icon?: string; tone?: number };
  /** It makes a plugin: its ohmygame.json names the plugin's folder (a plugin project, `omg new --kind plugin`). */
  plugin?: true;
  /** Metadata read from the plugin project's `omg-plugin.json` so rails and Plugins › Mine show its name and icon even when unlinked. */
  pluginInfo?: ProjectPluginInfo;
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
    const records = await this.#load();
    const now = new Date();
    const known = records.get(root);
    const plugin = (await chosenPlugin(root)) ? (true as const) : undefined;
    if (known && !options.force && known.plugin === plugin && now.getTime() - Date.parse(known.lastUsedAt) < TOUCH_EVERY_MS) return;
    records.set(root, { root, addedAt: known?.addedAt ?? now.toISOString(), lastUsedAt: now.toISOString(), ...(plugin ? { plugin } : {}) });
    await this.#save(records);
  }

  /** Set when projects.json couldn't be read: changes are kept in memory only. */
  get unreadable(): boolean {
    return this.#unreadable;
  }

  /** Newest use first. */
  async list(): Promise<ProjectListing[]> {
    const records = [...(await this.#load()).values()].sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
    return Promise.all(
      records.map(async (record) => {
        const missing = !existsSync(path.join(record.root, PROJECT_FILE));
        const settings = missing ? undefined : await readProjectSettings(record.root);
        const title = missing ? undefined : await chosenTitle(record.root, settings);
        const pluginFolder = missing ? undefined : await chosenPlugin(record.root, settings);
        const plugin = missing ? Boolean(record.plugin) : Boolean(pluginFolder);
        const cover = missing ? undefined : ((await chosenCover(record.root, settings)) ?? (plugin ? undefined : await latestShot(record.root)));
        const icon = missing ? undefined : await chosenIcon(record.root, settings);
        const symbol = missing ? undefined : await chosenSymbol(record.root, settings);
        const pluginInfo = pluginFolder ? await readPluginInfo(pluginFolder) : undefined;
        return {
          ...record,
          name: path.basename(record.root),
          ...(title ? { title } : {}),
          missing,
          ...(cover ? { cover } : {}),
          ...(icon ? { icon } : {}),
          ...(symbol ? { symbol } : {}),
          ...(plugin ? { plugin: true as const } : {}),
          ...(pluginInfo ? { pluginInfo } : {}),
        };
      }),
    );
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
    records.set(to, { root: to, addedAt: known?.addedAt ?? new Date().toISOString(), lastUsedAt: new Date().toISOString(), ...(known?.plugin ? { plugin: true as const } : {}) });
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
