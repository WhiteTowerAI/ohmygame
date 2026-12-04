import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Check } from "typebox/value";
import type { ProjectFile } from "../shared/project-file.js";
import { PROJECT_PLUGINS_DIRECTORY } from "../shared/project-layout.js";
import { isMarketId, OFFICIAL_SKILL_PUBLISHER } from "../shared/skills.js";
import { readProjectFile, writeProjectFile } from "./project-plugins.js";
import type { SkillLibrary } from "./skill-library.js";
import { SKILL_RELEASE_KEYS, SkillRelease, verifySkillRelease } from "./skill-market.js";

// Skills the app brings along, installed for every project: the Web Game
// Studio and Game Studio collections, which used to come as plugins.
// `config/preinstalled-skills.json` pins them to the Skills market's signed
// releases; building the app downloads and checks them into the preinstalled
// plugins' folder, under `skills/` (scripts/prepare-preinstalled-plugins.ts).
// When the app starts it installs them as installing them from the market
// would, so the market updates them later. A receipt remembers the version it
// installed and the ones the person removed, which don't come back. See
// docs/skills.md.

export interface PreinstalledSkill {
  /** The id of the market collection it belongs to. */
  collection: string;
  release: SkillRelease;
}

/** `config/preinstalled-skills.json`, and the prepared folder's `index.json`. */
export interface PreinstalledSkillsLock {
  /** 2: releases by `publisher/name`, from the market's index v2. */
  version: 2;
  skills: PreinstalledSkill[];
}

/**
 * The plugins whose Skills moved to the preinstalled collections, by the
 * collection each became. A project's `false` for the plugin turns its Skills
 * off there, and the app removes the plugin once it has installed them.
 *
 * compat: since the Skills migration (2026-12), remove from beta.9 and
 * 2027-03-01, once people have had a release to move over.
 */
export const RETIRED_SKILL_PLUGINS: Readonly<Record<string, string>> = {
  "ohmygame/web-game-studio": "ohmygame/web-game-studio",
  "ohmygame/game-studio": "ohmygame/game-studio",
};

/**
 * Writes `false` for a retired plugin in each project whose file doesn't
 * name it, so the project keeps it off as it was under the every-project
 * switch. `initial` is the file for a project that has none. A project that
 * carries its own copy of the plugin keeps it; one whose file can't be read
 * or written is left as it is.
 *
 * compat: as `RETIRED_SKILL_PLUGINS`.
 */
export async function keepRetiredPluginOff(id: string, projects: readonly { folder: string; initial: ProjectFile }[]): Promise<void> {
  for (const { folder, initial } of projects) {
    try {
      if (await lstat(path.join(folder, ...PROJECT_PLUGINS_DIRECTORY.split("/"), ...id.split("/"))).then(() => true, () => false)) continue;
      const read = await readProjectFile(folder);
      if (read && (!read.ok || read.file.plugins?.[id] !== undefined)) continue;
      await writeProjectFile(folder, (file) => file.plugins?.[id] === undefined ? { ...file, plugins: { ...file.plugins, [id]: false } } : file, initial);
    } catch {
      // Unreadable, or its folder is gone: nothing to keep there.
    }
  }
}

/** The folder a pinned Skill installs as: the name in its id. */
export function preinstalledSkillName(release: Pick<SkillRelease, "id">): string {
  return release.id.slice(release.id.indexOf("/") + 1);
}

/** A prepared archive's file name. */
export function preinstalledSkillFile(release: Pick<SkillRelease, "id" | "version">): string {
  return `${preinstalledSkillName(release)}-${release.version}.zip`;
}

export function isPreinstalledSkillsLock(value: unknown): value is PreinstalledSkillsLock {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const lock = value as Partial<PreinstalledSkillsLock>;
  if (lock.version !== 2 || !Array.isArray(lock.skills)) return false;
  // They install side by side for every project, so their names differ too.
  const names = new Set<string>();
  for (const entry of lock.skills as unknown[]) {
    if (!entry || typeof entry !== "object") return false;
    const { collection, release } = entry as Partial<PreinstalledSkill>;
    if (!isMarketId(collection) || !Check(SkillRelease, release) || !isMarketId(release.id) || names.has(preinstalledSkillName(release))) return false;
    names.add(preinstalledSkillName(release));
  }
  return true;
}

/** What the app knows of the plugins in `RETIRED_SKILL_PLUGINS`. */
export interface RetiredSkillPlugins {
  /** The person removed it, or turned it off for every project. */
  off(id: string): Promise<boolean>;
  /**
   * Off for every project but on in some: writes `false` for it in the
   * projects that left it to that switch, so its Skills stay off there.
   */
  keepOffWhereInherited(id: string): Promise<void>;
  /** Removes every version installed. */
  uninstall(id: string): Promise<void>;
}

interface Receipt {
  /** The version this installed, the only one it updates. */
  version?: string;
  removed: boolean;
}

interface State {
  version: 2;
  /** By the Skill's market id. */
  skills: Record<string, Receipt>;
  /** Plugins from `RETIRED_SKILL_PLUGINS` already moved over. */
  retired: string[];
}

export class PreinstalledSkillManager {
  readonly #statePath: string;
  #ready?: Promise<void>;
  #writes: Promise<unknown> = Promise.resolve();
  #entries: PreinstalledSkill[] = [];
  #state: State = { version: 2, skills: {}, retired: [] };

  constructor(private readonly directory: string | undefined, dataDirectory: string) {
    this.#statePath = path.join(dataDirectory, "skill-library", "preinstalled.json");
  }

  load(): Promise<void> {
    return this.#ready ??= this.#load();
  }

  async #load(): Promise<void> {
    if (this.directory) {
      const value = await readFile(path.join(this.directory, "index.json"), "utf8").then(JSON.parse, (cause: NodeJS.ErrnoException) => {
        if (cause.code === "ENOENT") return { version: 2, skills: [] };
        throw cause;
      });
      if (!isPreinstalledSkillsLock(value)) throw new Error("Invalid preinstalled Skills index");
      this.#entries = value.skills;
    }
    try {
      const value = JSON.parse(await readFile(this.#statePath, "utf8")) as unknown;
      if (isState(value, 2)) this.#state = value;
      else if (isState(value, 1)) {
        this.#state = stateFromVersion1(value);
        await this.#update((state) => state);
      } else throw new Error("Invalid preinstalled Skills state");
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    }
  }

  /**
   * Moves the people who had a retired plugin over, then installs the pinned
   * Skills missing for every project and updates the ones this installed
   * that are still as installed. Returns what went wrong, to log.
   */
  async seed(library: SkillLibrary, plugins: RetiredSkillPlugins): Promise<string[]> {
    try {
      await this.load();
    } catch (cause) {
      return [`Could not read the preinstalled Skills: ${message(cause)}`];
    }
    if (!this.#entries.length) return [];
    const errors: string[] = [];
    const retiring = Object.entries(RETIRED_SKILL_PLUGINS).filter(([id]) => !this.#state.retired.includes(id));
    const unread = new Set<string>();
    for (const [id, collection] of retiring) {
      try {
        // Off before, its Skills stay off: they aren't installed, as if the person had removed them.
        if (await plugins.off(id)) {
          for (const entry of this.#entries)
            if (entry.collection === collection && !this.#receipt(entry.release.id)) await this.#setReceipt(entry.release.id, { removed: true });
        } else await plugins.keepOffWhereInherited(id);
      } catch (cause) {
        unread.add(id);
        errors.push(`Could not read whether ${id} was on: ${message(cause)}`);
      }
    }
    const failed = new Set<string>();
    for (const collection of new Set(this.#entries.map((entry) => entry.collection))) {
      try {
        await this.#seedCollection(library, collection);
      } catch (cause) {
        failed.add(collection);
        errors.push(`Could not install the preinstalled ${collection} Skills: ${message(cause)}`);
      }
    }
    // The plugin goes once its Skills are in, so it never leaves the person with neither.
    for (const [id, collection] of retiring) {
      if (failed.has(collection) || unread.has(id)) continue;
      try {
        await plugins.uninstall(id);
        await this.#update((state) => ({ ...state, retired: [...state.retired, id] }));
      } catch (cause) {
        errors.push(`Could not remove ${id}, whose Skills are installed now: ${message(cause)}`);
      }
    }
    return errors;
  }

  async #seedCollection(library: SkillLibrary, collection: string): Promise<void> {
    const wanted = this.#entries.filter((entry) => entry.collection === collection && !this.#receipt(entry.release.id)?.removed);
    if (!wanted.length) return;
    const present = new Set((await library.list()).global.map((skill) => skill.name));
    const market = new Map((await library.marketInstalls({ scope: "global" })).map((skill) => [skill.id, skill]));
    const missing = wanted.filter((entry) => !present.has(preinstalledSkillName(entry.release)));
    // Only a copy this installed, at the version it installed, unchanged: the person's own updates and edits stay.
    const stale = wanted.filter((entry) => {
      const installed = market.get(entry.release.id);
      const receipt = this.#receipt(entry.release.id);
      return installed && !installed.modified && installed.version !== entry.release.version && receipt?.version === installed.version;
    });
    if (missing.length) await library.installMarket(await this.#downloads(missing), { scope: "global" }, { collection });
    if (stale.length) {
      const names = stale.map((entry) => preinstalledSkillName(entry.release));
      await library.installMarket(await this.#downloads(stale), { scope: "global" }, { collection, replace: names, update: { confirmed: false } });
    }
    for (const entry of [...missing, ...stale]) await this.#setReceipt(entry.release.id, { version: entry.release.version, removed: false });
  }

  async #downloads(entries: readonly PreinstalledSkill[]): Promise<{ id: string; name: string; version: string; archive: Buffer }[]> {
    return Promise.all(entries.map(async ({ release }) => {
      const archive = await readFile(path.join(this.directory!, preinstalledSkillFile(release)));
      if (archive.length !== release.size || createHash("sha256").update(archive).digest("hex") !== release.sha256 || !verifySkillRelease(release, SKILL_RELEASE_KEYS))
        throw new Error(`${release.id}'s archive failed its check`);
      return { id: release.id, name: preinstalledSkillName(release), version: release.version, archive };
    }));
  }

  /** The person removed the Skill of this name for every project, or moved it into one, so it doesn't come back when the app starts. */
  async markRemoved(name: string): Promise<void> {
    await this.load();
    for (const entry of this.#entries) if (preinstalledSkillName(entry.release) === name) await this.#setReceipt(entry.release.id, { removed: true });
  }

  #receipt(id: string): Receipt | undefined {
    return Object.hasOwn(this.#state.skills, id) ? this.#state.skills[id] : undefined;
  }

  #setReceipt(id: string, receipt: Receipt): Promise<void> {
    return this.#update((state) => ({ ...state, skills: { ...state.skills, [id]: receipt } }));
  }

  #update(change: (state: State) => State): Promise<void> {
    const write = this.#writes.catch(() => {}).then(async () => {
      const next = change(this.#state);
      await mkdir(path.dirname(this.#statePath), { recursive: true });
      const temporary = `${this.#statePath}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
        await rename(temporary, this.#statePath);
        this.#state = next;
      } finally {
        await rm(temporary, { force: true }).catch(() => undefined);
      }
    });
    this.#writes = write;
    return write;
  }
}

function isState(value: unknown, version: 1 | 2): value is State {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const state = value as { version?: unknown; skills?: Record<string, Receipt>; retired?: unknown[] };
  return state.version === version && Boolean(state.skills) && typeof state.skills === "object" && !Array.isArray(state.skills)
    && Array.isArray(state.retired) && state.retired.every((id) => typeof id === "string")
    && Object.values(state.skills ?? {}).every((receipt) => Boolean(receipt) && typeof receipt === "object" && typeof receipt.removed === "boolean"
      && (receipt.version === undefined || typeof receipt.version === "string"));
}

/**
 * Version 1 kept receipts by name, when every preinstalled Skill was OhMyGame's.
 *
 * compat: since beta.5.15, remove from beta.7 and 2027-01-15. Receipts written before market ids.
 */
function stateFromVersion1(state: State): State {
  const skills: Record<string, Receipt> = {};
  for (const [name, receipt] of Object.entries(state.skills)) skills[name.includes("/") ? name : `${OFFICIAL_SKILL_PUBLISHER}/${name}`] = receipt;
  return { ...state, version: 2, skills };
}

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
