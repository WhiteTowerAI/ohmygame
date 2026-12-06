// The projects this engine has seen: made with `omg new`/`init`, or worked in
// with a project command. Kept in <home>/projects.json; a project's own files
// stay in its folder, so a folder moved away is only marked missing.
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { chosenCover, chosenIcon, chosenPlugin, chosenSymbol, PROJECT_FILE } from "./paths.ts";

export interface ProjectRecord {
  root: string;
  addedAt: string;
  lastUsedAt: string;
}

export interface ProjectListing extends ProjectRecord {
  name: string;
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
  /** The file is there but this version can't read it: never write over it. */
  #unreadable = false;
  #writing: Promise<void> = Promise.resolve();

  constructor(home: string) {
    this.#file = path.join(home, FILE);
  }

  async #load(): Promise<Map<string, ProjectRecord>> {
    if (this.#records) return this.#records;
    let records: ProjectRecord[] = [];
    let text: string | undefined;
    try {
      text = await readFile(this.#file, "utf8");
    } catch {
      // No file yet.
    }
    if (text !== undefined) {
      try {
        const document = JSON.parse(text) as { version?: number; projects?: ProjectRecord[] };
        if (document.version !== 1 || !Array.isArray(document.projects)) throw new Error("unknown version");
        records = document.projects;
      } catch {
        this.#unreadable = true;
      }
    }
    this.#records = new Map(records.map((record) => [record.root, record]));
    return this.#records;
  }

  #save(records: Map<string, ProjectRecord>): Promise<void> {
    if (this.#unreadable) return Promise.resolve();
    const text = `${JSON.stringify({ version: 1, projects: [...records.values()] }, null, 2)}\n`;
    // One write at a time, each complete: written beside, then moved over.
    const write = this.#writing.then(async () => {
      await mkdir(path.dirname(this.#file), { recursive: true });
      const temporary = `${this.#file}.${process.pid}.tmp`;
      await writeFile(temporary, text, { mode: 0o600 });
      await rename(temporary, this.#file);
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
    if (known && !options.force && now.getTime() - Date.parse(known.lastUsedAt) < TOUCH_EVERY_MS) return;
    records.set(root, { root, addedAt: known?.addedAt ?? now.toISOString(), lastUsedAt: now.toISOString() });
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
        const cover = missing ? undefined : ((await chosenCover(record.root)) ?? (await latestShot(record.root)));
        const icon = missing ? undefined : await chosenIcon(record.root);
        const symbol = missing ? undefined : await chosenSymbol(record.root);
        const plugin = !missing && (await chosenPlugin(record.root));
        return { ...record, name: path.basename(record.root), missing, ...(cover ? { cover } : {}), ...(icon ? { icon } : {}), ...(symbol ? { symbol } : {}), ...(plugin ? { plugin: true as const } : {}) };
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
    records.set(to, { root: to, addedAt: known?.addedAt ?? new Date().toISOString(), lastUsedAt: new Date().toISOString() });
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

export async function latestShot(root: string): Promise<string | undefined> {
  const runs = path.join(root, ".ohmygame", "playtest");
  const names = (await readdir(runs).catch(() => [] as string[])).sort().reverse();
  for (const name of names) {
    const shots = (await readdir(path.join(runs, name)).catch(() => [] as string[])).filter((file) => /^\d+\.png$/.test(file));
    if (shots.length) return path.join(runs, name, shots.sort((a, b) => Number.parseInt(b) - Number.parseInt(a))[0]!);
  }
  return undefined;
}
