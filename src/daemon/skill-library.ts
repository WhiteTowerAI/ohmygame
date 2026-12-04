import { createHash, randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  isSkillName,
  OFFICIAL_SKILL_PUBLISHER,
  PROJECT_SKILLS_FOLDER,
  SKILL_ARCHIVE_MAX_BYTES,
  SKILL_COVER_FILE,
  SKILL_STAGING_PREFIX,
  SKILL_ARCHIVE_MAX_ENTRIES,
  type InstalledSkill,
  type InspectSkillsResult,
  type InstallSkillsResult,
  type SkillFileEntry,
  type SkillInstallSource,
  type SkillScope,
  type SkillSource,
  type SkillsView,
} from "../shared/skills.js";
import { extractArchive, extractTarball } from "./archive-extraction.js";
import { copySkills, frontmatter, PluginConversionError } from "./plugin-conversion.js";
import { listPluginFiles, openPluginFile } from "./plugin-files.js";
import type { PluginSkillRegistration } from "./plugin-runtime.js";
import { appWidePluginSuits } from "../shared/project-runtime.js";
import { projectFolderKey, readProjectFile, writeProjectFile, type ProjectKind } from "./project-plugins.js";
import { parseSkillMetadata } from "./skill-metadata.js";
import { RETIRED_SKILL_PLUGINS } from "./preinstalled-skills.js";

// The Skills the person installs outside plugins. Those for every project are
// folders in `<directory>/skills/`; those for one project are folders in its
// `.agents/skills/`, which Pi, Codex and OpenCode read by themselves and which
// travel with the project. `<directory>/sources.json` remembers where each
// came from. A project turns an all-projects Skill off in its `ohmygame.json`.
// See docs/skills.md.

export class SkillLibraryError extends Error {
  /**
   * `code`: `skill-taken` when a Skill of the name is there, `skill-changed` when an update would replace changed files.
   * `names`: for `skill-taken`, the names a different Skill has there, which installing beside it would rename.
   */
  constructor(message: string, readonly statusCode = 400, readonly code?: "skill-taken" | "skill-changed", readonly names?: string[]) {
    super(message);
  }
}

/** GitHub as the plugin sources reach it: a branch's or tag's commit, and a commit's files. */
export interface SkillGitHub {
  gitHubCommit(repository: string, ref: string | undefined): Promise<string | undefined>;
  downloadGitHub(repository: string, commit: string, file: string, maxBytes: number): Promise<void>;
}

/** Every project, or one project's folder. */
export type SkillPlace = { scope: "global" } | { scope: "project"; folder: string };

interface SourceRecord {
  source?: SkillSource;
  collection?: string;
  installedAt: string;
  /** For a market Skill: a hash of its files as installed, so a change to them shows before an update replaces it. */
  hash?: string;
}

/** The shape of `sources.json`; project Skills by the project's real folder. */
interface Records {
  version: 2;
  global: Record<string, SourceRecord>;
  projects: Record<string, Record<string, SourceRecord>>;
}

interface Fetched {
  /** The folder the Skills are in, and the paths in it to look for them. */
  root: string;
  declared: string[];
  source: SkillSource;
  /** Each Skill's own, where they differ, as the market's versions do. */
  sources?: Record<string, SkillSource>;
  /** Named for a source that holds more than one Skill. */
  collection: string;
  /** Recorded even for one Skill: the market's collection it belongs to. */
  inCollection?: true;
  cleanup?: () => Promise<void>;
}

const IMAGE = /\.(?:png|jpe?g|gif|webp|avif|svg)$/i;
/** A README's first image, Markdown or HTML, by a path inside the Skill. */
const README_IMAGES = /!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)|<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi;

export class SkillLibrary {
  #writes: Promise<unknown> = Promise.resolve();
  readonly #listeners = new Set<(folder?: string) => void>();

  constructor(
    /** `<data>/skill-library`. */
    private readonly directory: string,
    private readonly github?: SkillGitHub,
  ) {}

  /** Where the Skills for every project are. */
  get globalRoot(): string {
    return path.join(this.directory, "skills");
  }

  /** Called with the project's folder when its own Skills change, or with none for every project's. */
  onChange(listener: (folder?: string) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async list(projectFolder?: string): Promise<SkillsView> {
    const global = await this.#read({ scope: "global" });
    if (!projectFolder) return { global };
    const folder = await projectFolderKey(projectFolder);
    const off = await this.#offIn(folder);
    return {
      global: global.map((skill) => ({ ...skill, on: !off.has(skill.name) })),
      project: await this.#read({ scope: "project", folder }),
    };
  }

  /**
   * Installs the Skills a source holds, or the ones `names` lists. A Skill of
   * the same name is replaced only with `replace`; otherwise nothing is installed.
   */
  async install(source: SkillInstallSource, place: SkillPlace, options: { names?: string[]; replace?: boolean } = {}): Promise<InstallSkillsResult> {
    return this.#installFetched(await this.#fetch(source), place, options);
  }

  /** The same, from a ZIP the person chose. */
  async installArchive(archive: Buffer, place: SkillPlace, options: { name?: string; names?: string[]; replace?: boolean } = {}): Promise<InstallSkillsResult> {
    return this.#installFetched(await this.#unpack(archive, options.name), place, options);
  }

  /**
   * Skills from the market, each checked against its signed digest already,
   * recorded at its version with a hash of its files. `replace` names the
   * folders they may replace. `update` replaces only a Skill from the market,
   * and, unless `confirmed`, only one whose files are as installed. `local`
   * gives a market Skill's folder here where it isn't its name, for one
   * installed beside another of its name before; with `rename`, one whose name
   * a different Skill has here is installed beside it as `<name>-<publisher>`.
   * Either way the paths the Skills link to each other by follow.
   */
  async installMarket(downloads: readonly { id: string; name: string; version: string; archive: Buffer }[], place: SkillPlace, options: {
    replace?: readonly string[];
    collection?: string;
    update?: { confirmed: boolean };
    local?: Readonly<Record<string, string>>;
    rename?: boolean;
  } = {}): Promise<InstallSkillsResult> {
    const folder = await mkdtemp(path.join(tmpdir(), "ohmygame-skill-"));
    const cleanup = () => rm(folder, { recursive: true, force: true });
    try {
      const unpacked = path.join(folder, "skills");
      await mkdir(unpacked);
      for (const [at, download] of downloads.entries()) {
        const file = path.join(folder, `${at}.zip`);
        await writeFile(file, download.archive, { flag: "wx" });
        // Each archive holds its Skill's folder, so they unpack side by side.
        await extractArchive(file, unpacked, {
          maxEntries: SKILL_ARCHIVE_MAX_ENTRIES,
          maxBytes: SKILL_ARCHIVE_MAX_BYTES,
          error: (reason) => new SkillLibraryError(`${download.name} can't be unpacked (${reason}).`),
        });
      }
      const sources = Object.fromEntries(downloads.map(({ id, name, version }): [string, SkillSource] => [name, { type: "market", id, version }]));
      return await this.#installFetched({
        root: unpacked,
        declared: ["."],
        source: sources[downloads[0]!.name]!,
        sources,
        collection: options.collection ?? downloads[0]!.name,
        ...(options.collection ? { inCollection: true as const } : {}),
      }, place, {
        names: downloads.map(({ name }) => name),
        ...(options.replace ? { replace: options.replace } : {}),
        ...(options.update ? { update: options.update } : {}),
        ...(options.local ? { local: options.local } : {}),
        ...(options.rename ? { rename: true } : {}),
      });
    } finally {
      await cleanup();
    }
  }

  /**
   * The market Skills installed in a place, at their versions, and whether
   * their files changed since; one that can't be read counts as changed.
   */
  async marketInstalls(place: SkillPlace): Promise<{ id: string; name: string; version: string; modified: boolean }[]> {
    const records = this.#recordsFor(await this.#loadRecords(), place.scope === "global" ? place : { scope: "project", folder: await projectFolderKey(place.folder) });
    const root = await this.#root(place, false);
    const installs: { id: string; name: string; version: string; modified: boolean }[] = [];
    for (const [name, record] of Object.entries(records)) {
      if (record.source?.type !== "market" || !isSkillName(name)) continue;
      const folder = path.join(root, name);
      // A folder that became a link elsewhere isn't the Skill that was installed.
      if (!(await lstat(folder).catch(() => undefined))?.isDirectory()) continue;
      if (!(await lstat(path.join(folder, "SKILL.md")).catch(() => undefined))?.isFile()) continue;
      const hash = await folderHash(folder).catch(() => undefined);
      installs.push({ id: record.source.id, name, version: record.source.version, modified: record.hash !== undefined && record.hash !== hash });
    }
    return installs.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** The Skills a source holds, without installing them, and which of them `place` already has. */
  async inspect(source: SkillInstallSource, place: SkillPlace): Promise<InspectSkillsResult> {
    return this.#inspectFetched(await this.#fetch(source), place);
  }

  async inspectArchive(archive: Buffer, place: SkillPlace, options: { name?: string } = {}): Promise<InspectSkillsResult> {
    return this.#inspectFetched(await this.#unpack(archive, options.name), place);
  }

  /** A project's own Skills, without the ones for every project. */
  async projectSkills(projectFolder: string): Promise<InstalledSkill[]> {
    return this.#read({ scope: "project", folder: await projectFolderKey(projectFolder) });
  }

  async remove(name: string, place: SkillPlace): Promise<void> {
    await this.#write(async (records, files) => {
      const at = await this.#skillFolder(name, place);
      const staging = await files.stage(path.dirname(at));
      await files.move(at, path.join(staging, name));
      delete this.#recordsFor(records, place)[name];
    });
    this.#changed(place);
  }

  /** Moves a Skill between every project and one project, keeping where it came from. */
  async move(name: string, from: SkillPlace, to: SkillPlace): Promise<InstalledSkill> {
    if (from.scope === to.scope && (from.scope === "global" || from.folder === (to as { folder: string }).folder))
      throw new SkillLibraryError("The Skill is already there.");
    const moved = await this.#write(async (records, files) => {
      const source = await this.#skillFolder(name, from);
      const root = await this.#root(to, true);
      const target = path.join(root, name);
      if (await exists(target)) throw new SkillLibraryError(`There is already a Skill named ${name} there.`, 409);
      try {
        await files.move(source, target);
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== "EXDEV") throw cause;
        const copy = path.join(await files.stage(root), name);
        await cp(source, copy, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
        await files.move(source, path.join(await files.stage(path.dirname(source)), name));
        await files.move(copy, target);
      }
      const record = this.#recordsFor(records, from)[name];
      delete this.#recordsFor(records, from)[name];
      if (record) this.#recordsFor(records, to)[name] = record;
      return (await describe(target, name, to.scope, record))!;
    });
    this.#changed(from);
    this.#changed(to);
    return moved;
  }

  /**
   * Turns an all-projects Skill on or off in one project, in its
   * `ohmygame.json`. `initialType` is written when the project has no file yet.
   */
  async setOn(projectFolder: string, name: string, on: boolean, initialType: string): Promise<void> {
    if (!isSkillName(name)) throw new SkillLibraryError("Not a Skill name.");
    const folder = await projectFolderKey(projectFolder);
    await this.#writes;
    if (!on) await this.#skillFolder(name, { scope: "global" });
    const current = await readProjectFile(folder);
    if (on && !current) return;
    if (current && !current.ok) throw new SkillLibraryError(`ohmygame.json is invalid: ${current.issues.join("; ")}`, 409);
    const pluginOff = on && current?.ok && await this.#offByRetiredPlugin(current.file, name);
    await writeProjectFile(folder, (file) => {
      const { [name]: _previous, ...rest } = file.skills ?? {};
      // `true` outlasts the switch of the plugin it came from (`RETIRED_SKILL_PLUGINS`).
      const skills = on ? (pluginOff ? { ...rest, [name]: true } : rest) : { ...rest, [name]: false };
      const { skills: _skills, ...others } = file;
      return Object.keys(skills).length ? { ...others, skills } : others;
    }, { type: initialType });
    this.#changed({ scope: "project", folder });
  }

  /**
   * Registrations to hand an agent, including project Skills when it cannot
   * discover them itself. With the project's `kind`, an all-projects Skill
   * that names other kinds of project in its metadata is left out.
   */
  async sessionSkills(projectFolder?: string, includeProject = false, kind?: ProjectKind): Promise<PluginSkillRegistration[]> {
    await this.#writes;
    const global = await this.#folders({ scope: "global" }).catch(() => []);
    if (!projectFolder) return global.map((folder) => ({ path: path.join(folder, "SKILL.md") }));
    const folder = await projectFolderKey(projectFolder).catch(() => projectFolder);
    const [own, off] = await Promise.all([
      this.#folders({ scope: "project", folder }).catch(() => []),
      this.#offIn(folder),
    ]);
    for (const local of own) off.add(path.basename(local));
    const folders: string[] = [];
    for (const entry of global) {
      if (off.has(path.basename(entry))) continue;
      if (kind && !appWidePluginSuits(await skillProjectTypes(entry), kind)) continue;
      folders.push(entry);
    }
    if (includeProject) folders.push(...own);
    return folders.map((entry) => ({ path: path.join(entry, "SKILL.md") }));
  }

  /** An installed Skill's folder. */
  async folder(name: string, place: SkillPlace): Promise<string> {
    await this.#writes;
    return this.#skillFolder(name, place);
  }

  /** A Skill's files, for its page. Hidden files are left out. */
  async files(name: string, place: SkillPlace): Promise<{ entries: SkillFileEntry[]; truncated: boolean }> {
    await this.#writes;
    const folder = await this.#skillFolder(name, place);
    const listed = await listPluginFiles(folder, { recursive: true });
    return {
      entries: listed.entries.map(({ path: relative, kind, size, mediaType }) => ({
        path: relative, kind, ...(size === undefined ? {} : { size }), ...(mediaType ? { mediaType } : {}),
      })),
      truncated: listed.truncated,
    };
  }

  /** One of a Skill's files, opened so that what is read is what was checked. */
  async open(name: string, place: SkillPlace, relative: string) {
    await this.#writes;
    return openPluginFile(await this.#skillFolder(name, place), relative);
  }

  async #installFetched(fetched: Fetched, place: SkillPlace, { names, replace = false, update, local: given = {}, rename = false }: {
    names?: string[];
    /** Every Skill there may be replaced, or only those named. */
    replace?: boolean | readonly string[];
    update?: { confirmed: boolean };
    /** Market Skills' folders here, by name, where they differ. */
    local?: Readonly<Record<string, string>>;
    /** A market Skill whose name a different Skill has here goes beside it under its publisher's name. */
    rename?: boolean;
  }): Promise<InstallSkillsResult> {
    try {
      const result = await this.#write(async (records, files) => {
        const root = await this.#root(place, true);
        const staging = await files.stage(root);
        const copied = await copySkills(fetched.root, fetched.declared, path.join(staging, "new"), {
          label: fetched.collection,
        }).catch((cause: unknown) => {
          if (cause instanceof PluginConversionError) throw new SkillLibraryError(cause.message);
          throw cause;
        });
        const found = Object.values(copied.skills);
        const missing = names?.filter((name) => !found.includes(name)) ?? [];
        if (missing.length) throw new SkillLibraryError(`There is no Skill named ${missing.join(", ")} here.`, 404);
        // The market's archives install exactly the Skills its signatures name.
        const unlisted = fetched.sources ? found.filter((name) => !names?.includes(name)) : [];
        if (unlisted.length) throw new SkillLibraryError(`The market's download holds Skills it didn't list: ${unlisted.join(", ")}.`, 502);
        const chosen = names ? await withLinked(path.join(staging, "new"), found, names) : found;
        if (!chosen.length) throw new SkillLibraryError("There is no SKILL.md here.");
        const current = this.#recordsFor(records, place);
        // Each Skill's folder here, its name unless the market's Skill has another here or gets one now.
        const local = new Map(chosen.map((name) => [name, fetched.sources && Object.hasOwn(given, name) ? given[name]! : name]));
        // There already as this Skill, from the market, rather than another of its name.
        const same = (name: string) => {
          const record = current[local.get(name)!];
          const source = fetched.sources?.[name];
          return record?.source?.type === "market" && source?.type === "market" && record.source.id === source.id;
        };
        const allowed = (name: string) => replace === true || (Array.isArray(replace) && replace.includes(local.get(name)!));
        const takenNow = async () => {
          const taken: string[] = [];
          for (const name of chosen) if (await exists(path.join(root, local.get(name)!))) taken.push(name);
          return taken;
        };
        let taken = await takenNow();
        if (rename && fetched.sources) {
          const used = new Set([...local.values()]);
          for (const name of taken.filter((each) => !allowed(each) && !same(each))) {
            const source = fetched.sources[name]!;
            const publisher = source.type === "market" ? source.id.slice(0, source.id.indexOf("/")) : "";
            const base = `${name}-${publisher}`.slice(0, 64).replace(/-+$/, "");
            let next = base;
            // Numbered within the 64 characters a name may have.
            for (let index = 2; used.has(next) || await exists(path.join(root, next)); index++)
              next = `${base.slice(0, 63 - String(index).length).replace(/-+$/, "")}-${index}`;
            used.add(next);
            local.set(name, next);
          }
          taken = await takenNow();
        }
        const refused = taken.filter((name) => !allowed(name));
        if (refused.length)
          throw new SkillLibraryError(`There is already a Skill named ${refused.map((name) => local.get(name)!).join(", ")}. Replace it to install this one.`, 409, "skill-taken",
            refused.filter((name) => !same(name)).map((name) => local.get(name)!));
        await renameSkills(path.join(staging, "new"), chosen, new Map([...Object.entries(fetched.sources ? given : {}), ...local]));
        if (update) {
          // Checked again here, where nothing else writes: the page's view of it may be old.
          for (const name of taken.map((each) => local.get(each)!)) {
            const record = current[name];
            if (record?.source?.type !== "market")
              throw new SkillLibraryError(`${name} here didn't come from the market; it isn't updated.`, 409);
            if (!update.confirmed && record.hash !== undefined && record.hash !== await folderHash(path.join(root, name)).catch(() => undefined))
              throw new SkillLibraryError(`${name}'s files were changed here. Updating replaces those changes.`, 409, "skill-changed");
          }
        }
        await mkdir(path.join(staging, "old"));
        for (const name of chosen.map((each) => local.get(each)!)) {
          if (await exists(path.join(root, name))) await files.move(path.join(root, name), path.join(staging, "old", name));
          await files.move(path.join(staging, "new", name), path.join(root, name));
        }
        const installedAt = new Date().toISOString();
        const collection = fetched.inCollection || found.length > 1 ? fetched.collection : undefined;
        const into = this.#recordsFor(records, place);
        const installed: InstalledSkill[] = [];
        for (const [market, name] of [...local].sort(([, a], [, b]) => a.localeCompare(b))) {
          const source = fetched.sources?.[market] ?? fetched.source;
          into[name] = {
            source,
            ...(collection ? { collection } : {}),
            installedAt,
            ...(source.type === "market" ? { hash: await folderHash(path.join(root, name)) } : {}),
          };
          const skill = await describe(path.join(root, name), name, place.scope, into[name]);
          if (skill) installed.push(skill);
        }
        return { installed, notes: copied.notes };
      });
      this.#changed(place);
      return result;
    } finally {
      await fetched.cleanup?.();
    }
  }

  async #inspectFetched(fetched: Fetched, place: SkillPlace): Promise<InspectSkillsResult> {
    const folder = await mkdtemp(path.join(tmpdir(), "ohmygame-skill-"));
    try {
      const copied = await copySkills(fetched.root, fetched.declared, path.join(folder, "new"), { label: fetched.collection }).catch((cause: unknown) => {
        if (cause instanceof PluginConversionError) throw new SkillLibraryError(cause.message);
        throw cause;
      });
      const names = Object.values(copied.skills).sort((a, b) => a.localeCompare(b));
      if (!names.length) throw new SkillLibraryError("There is no SKILL.md here.");
      const root = await this.#root(place, false);
      const skills: InstalledSkill[] = [];
      const taken: string[] = [];
      for (const name of names) {
        const skill = await describe(path.join(folder, "new", name), name, place.scope, undefined);
        if (skill) skills.push(skill);
        if (await exists(path.join(root, name))) taken.push(name);
      }
      return { skills, taken, notes: copied.notes };
    } finally {
      await rm(folder, { recursive: true, force: true });
      await fetched.cleanup?.();
    }
  }

  async #unpack(archive: Buffer, fileName: string | undefined): Promise<Fetched> {
    const folder = await mkdtemp(path.join(tmpdir(), "ohmygame-skill-"));
    const cleanup = () => rm(folder, { recursive: true, force: true });
    try {
      const file = path.join(folder, "skills.zip");
      await writeFile(file, archive, { flag: "wx" });
      const unpacked = path.join(folder, "skills");
      await mkdir(unpacked);
      await extractArchive(file, unpacked, {
        maxEntries: SKILL_ARCHIVE_MAX_ENTRIES,
        maxBytes: SKILL_ARCHIVE_MAX_BYTES,
        include: (relative) => !relative.split("/").includes("__MACOSX"),
        error: (reason) => new SkillLibraryError(`This ZIP can't be unpacked (${reason}).`),
      });
      const name = fileName?.replace(/\.zip$/i, "");
      return {
        root: await singleFolder(unpacked),
        declared: ["."],
        source: { type: "archive", ...(name ? { name } : {}) },
        collection: name || "skills",
        cleanup,
      };
    } catch (cause) {
      await cleanup();
      throw cause;
    }
  }

  async #fetch(source: SkillInstallSource): Promise<Fetched> {
    if (source.type === "directory") {
      if (!path.isAbsolute(source.path)) throw new SkillLibraryError("Choose a folder by its full path.");
      const real = await realpath(source.path).catch(() => undefined);
      if (!real || !(await stat(real)).isDirectory()) throw new SkillLibraryError(`There is no folder at ${source.path}.`);
      return { root: real, declared: ["."], source: { type: "directory", path: real }, collection: path.basename(real) };
    }
    if (!this.github) throw new SkillLibraryError("GitHub isn't available.");
    const { repository, ref, folder } = await this.#gitHubTarget(source.url);
    const temporary = await mkdtemp(path.join(tmpdir(), "ohmygame-skill-"));
    const cleanup = () => rm(temporary, { recursive: true, force: true });
    try {
      const archive = path.join(temporary, "skills.tgz");
      await this.github.downloadGitHub(repository, ref.commit, archive, SKILL_ARCHIVE_MAX_BYTES);
      const unpacked = path.join(temporary, "skills");
      await mkdir(unpacked);
      await extractTarball(archive, unpacked, {
        maxEntries: SKILL_ARCHIVE_MAX_ENTRIES,
        maxBytes: SKILL_ARCHIVE_MAX_BYTES,
        error: (reason) => new SkillLibraryError(`This repository can't be unpacked (${reason}).`),
      });
      return {
        root: await singleFolder(unpacked),
        declared: [folder || "."],
        source: { type: "github", repository, commit: ref.commit, ...(ref.name ? { ref: ref.name } : {}), ...(folder ? { path: folder } : {}) },
        collection: folder ? path.posix.basename(folder) : repository.split("/")[1]!,
        cleanup,
      };
    } catch (cause) {
      await cleanup();
      throw cause;
    }
  }

  /**
   * A GitHub address as a repository, a commit and a folder in it. After
   * `/tree/` (or `/blob/`) come a branch or tag, which may have slashes, then
   * the folder; the shortest branch or tag that exists wins, as on GitHub.
   */
  async #gitHubTarget(url: string): Promise<{ repository: string; ref: { name?: string; commit: string }; folder?: string }> {
    const text = url.trim().replace(/^(?:https:\/\/)?(?:www\.)?github\.com\//i, "");
    const match = /^([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+?)(?:\.git)?(?:\/(?:tree|blob)\/([^?#]+?))?\/?(?:[?#].*)?$/.exec(text);
    if (!match || text === url.trim() || /^\.+$/.test(match[2]!))
      throw new SkillLibraryError(`Enter a GitHub address, like https://github.com/publisher/skills, not "${url.trim()}".`);
    const repository = `${match[1]}/${match[2]}`;
    const github = this.github!;
    if (!match[3]) {
      const commit = await github.gitHubCommit(repository, undefined);
      if (!commit) throw new SkillLibraryError(`Could not find ${repository} on GitHub.`, 404);
      return { repository, ref: { commit } };
    }
    let parts: string[];
    try {
      parts = match[3].split("/").map((part) => decodeURIComponent(part));
    } catch {
      throw new SkillLibraryError("This GitHub address isn't readable.");
    }
    if (parts.some((part) => !part || part === "." || part === ".." || part.includes("\\")))
      throw new SkillLibraryError("This GitHub address isn't readable.");
    // A link to a Skill's SKILL.md means its folder.
    if (parts.length > 1 && parts.at(-1) === "SKILL.md") parts = parts.slice(0, -1);
    for (let length = 1; length <= parts.length; length++) {
      const name = parts.slice(0, length).join("/");
      const commit = await github.gitHubCommit(repository, name);
      if (commit) {
        const folder = parts.slice(length).join("/");
        return { repository, ref: { name, commit }, ...(folder ? { folder } : {}) };
      }
    }
    throw new SkillLibraryError(`${repository} has no branch or tag named ${parts[0]}.`, 404);
  }

  /** The project's switches: the all-projects Skills it turned off. */
  async #offIn(folder: string): Promise<Set<string>> {
    const read = await readProjectFile(folder).catch(() => undefined);
    if (!read?.ok) return new Set();
    const skills = read.file.skills ?? {};
    const off = new Set(Object.entries(skills).filter(([, on]) => on === false).map(([name]) => name));
    for (const name of await this.#offByRetiredPlugins(read.file)) if (skills[name] !== true) off.add(name);
    return off;
  }

  /**
   * The all-projects Skills a project turned off as the plugin they came in.
   *
   * compat: since the Skills migration (2026-12), remove from beta.9 and
   * 2027-03-01, once projects have had a release to carry the switch over.
   */
  async #offByRetiredPlugins(file: { plugins?: Record<string, string | boolean> }): Promise<string[]> {
    const collections = Object.entries(RETIRED_SKILL_PLUGINS).filter(([plugin]) => file.plugins?.[plugin] === false).map(([, collection]) => collection);
    if (!collections.length) return [];
    const records = await this.#loadRecords().then((loaded) => loaded.global, () => ({} as Record<string, SourceRecord>));
    return Object.entries(records).filter(([, record]) => record.collection && collections.includes(record.collection)).map(([name]) => name);
  }

  async #offByRetiredPlugin(file: { plugins?: Record<string, string | boolean> }, name: string): Promise<boolean> {
    return (await this.#offByRetiredPlugins(file)).includes(name);
  }

  async #read(place: SkillPlace): Promise<InstalledSkill[]> {
    await this.#writes;
    // Sources a newer OhMyGame wrote don't hide the Skills; they only can't be shown.
    const records = await this.#loadRecords().then((loaded) => this.#recordsFor(loaded, place), () => ({} as Record<string, SourceRecord>));
    const skills: InstalledSkill[] = [];
    for (const folder of await this.#folders(place)) {
      const name = path.basename(folder);
      const skill = await describe(folder, name, place.scope, records[name]);
      if (skill) skills.push(skill);
    }
    return skills;
  }

  /** Agent startup needs only the SKILL.md paths, not covers or sizes for the library page. */
  async #folders(place: SkillPlace): Promise<string[]> {
    const root = await this.#root(place, false);
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw cause;
    }
    const folders: string[] = [];
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || !isSkillName(entry.name)) continue;
      const folder = path.join(root, entry.name);
      if ((await lstat(path.join(folder, "SKILL.md")).catch(() => undefined))?.isFile()) folders.push(folder);
    }
    return folders;
  }

  /** The folder a place's Skills are in; `create` makes it, refusing a link on the way. */
  async #root(place: SkillPlace, create: boolean): Promise<string> {
    if (place.scope === "global") {
      if (create) await mkdir(this.globalRoot, { recursive: true });
      return this.globalRoot;
    }
    let current = place.folder;
    for (const part of PROJECT_SKILLS_FOLDER.split("/")) {
      current = path.join(current, part);
      const info = await lstat(current).catch(() => undefined);
      if (info?.isSymbolicLink() || (info && !info.isDirectory()))
        throw new SkillLibraryError(`${PROJECT_SKILLS_FOLDER} in this project isn't a plain folder.`, 409);
      if (!info && create) await mkdir(current);
    }
    return current;
  }

  /** An installed Skill's folder, which must be a real folder with a SKILL.md. */
  async #skillFolder(name: string, place: SkillPlace): Promise<string> {
    if (!isSkillName(name)) throw new SkillLibraryError("Not a Skill name.");
    const folder = path.join(await this.#root(place, false), name);
    const info = await lstat(folder).catch(() => undefined);
    if (!info?.isDirectory() || !(await lstat(path.join(folder, "SKILL.md")).catch(() => undefined))?.isFile())
      throw new SkillLibraryError(`There is no Skill named ${name} here.`, 404);
    return folder;
  }

  #recordsFor(records: Records, place: SkillPlace): Record<string, SourceRecord> {
    if (place.scope === "global") return records.global;
    return (records.projects[place.folder] ??= {});
  }

  #loadRecords(): Promise<Records> {
    return readFile(path.join(this.directory, "sources.json"), "utf8")
      .then((text) => {
        const value: unknown = JSON.parse(text);
        if (!isObject(value)) throw new SkillLibraryError("The Skills' sources file can't be read.", 409);
        if (value.version !== 1 && value.version !== 2) throw new SkillLibraryError("The Skills' sources were written by a newer OhMyGame.", 409);
        if (!isObject(value.global) || !isObject(value.projects) || !Object.values(value.projects).every(isObject))
          throw new SkillLibraryError("The Skills' sources file can't be read.", 409);
        // Keep unknown fields when rewriting a supported version.
        return value.version === 1 ? recordsFromVersion1(value as unknown as Records) : value as unknown as Records;
      })
      .catch((cause: NodeJS.ErrnoException) => {
        if (cause.code === "ENOENT") return { version: 2 as const, global: {}, projects: {} };
        if (cause instanceof SyntaxError) throw new SkillLibraryError("The Skills' sources file can't be read.", 409);
        throw cause;
      });
  }

  /** Changes the folders and their receipt together; competing requests see the last completed change. */
  #write<T>(change: (records: Records, files: SkillFolderChanges) => Promise<T>): Promise<T> {
    const run = this.#writes.then(async () => {
      const records = await this.#loadRecords();
      const files = new SkillFolderChanges();
      let keepBackups = false;
      try {
        const result = await change(records, files);
        for (const [folder, skills] of Object.entries(records.projects)) if (!Object.keys(skills).length) delete records.projects[folder];
        await mkdir(this.directory, { recursive: true });
        const file = path.join(this.directory, "sources.json");
        const temporary = `${file}.${randomUUID()}.tmp`;
        try {
          await writeFile(temporary, `${JSON.stringify(records, null, 2)}\n`, { flag: "wx" });
          await rename(temporary, file);
        } catch (cause) {
          await rm(temporary, { force: true });
          throw cause;
        }
        return result;
      } catch (cause) {
        try {
          await files.restore();
        } catch (rollback) {
          keepBackups = true;
          throw new AggregateError([cause, rollback], "Could not restore the Skill folders. Their staging folders were kept.");
        }
        throw cause;
      } finally {
        if (!keepBackups) await files.cleanup();
      }
    });
    this.#writes = run.catch(() => {});
    return run;
  }

  #changed(place: SkillPlace): void {
    for (const listener of this.#listeners) listener(place.scope === "project" ? place.folder : undefined);
  }
}

/** Backups stay on the same filesystem as their originals so each rename can be undone. */
class SkillFolderChanges {
  readonly #temporary: string[] = [];
  readonly #moves: Array<[from: string, to: string]> = [];

  async stage(root: string): Promise<string> {
    const folder = await mkdtemp(path.join(root, SKILL_STAGING_PREFIX));
    this.#temporary.push(folder);
    return folder;
  }

  async move(from: string, to: string): Promise<void> {
    await rename(from, to);
    this.#moves.push([from, to]);
  }

  async restore(): Promise<void> {
    for (const [from, to] of this.#moves.reverse()) await rename(to, from);
  }

  async cleanup(): Promise<void> {
    await Promise.all(this.#temporary.map((folder) => rm(folder, { recursive: true, force: true })));
  }
}

/**
 * Version 1 knew one market, so its Skills went by name: each becomes
 * `ohmygame/<name>`, and the collection it came with `ohmygame/<collection>`.
 * The next write saves version 2.
 *
 * compat: since beta.5.15, remove from beta.7 and 2027-01-15. Market Skills installed before ids.
 */
function recordsFromVersion1(records: Records): Records {
  const migrate = (skills: Record<string, SourceRecord>) => {
    for (const [name, record] of Object.entries(skills)) {
      if (!isObject(record) || !isObject(record.source) || record.source.type !== "market") continue;
      const source = record.source as { id?: unknown };
      if (typeof source.id !== "string") source.id = `${OFFICIAL_SKILL_PUBLISHER}/${name}`;
      if (typeof record.collection === "string" && !record.collection.includes("/")) record.collection = `${OFFICIAL_SKILL_PUBLISHER}/${record.collection}`;
    }
  };
  migrate(records.global);
  for (const skills of Object.values(records.projects)) migrate(skills);
  return { ...records, version: 2 };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Gives Skills in `folder` the folders `local` names for them, with that name
 * in their `SKILL.md`, and points the paths their Markdown links to each other
 * by, `../<name>/`, at the folders `local` gives, theirs or ones there already.
 */
async function renameSkills(folder: string, names: readonly string[], local: ReadonlyMap<string, string>): Promise<void> {
  const moved = [...local].filter(([from, to]) => from !== to);
  if (!moved.length) return;
  const to = new Map(moved);
  const linked = new RegExp(`\\.\\./(${moved.map(([from]) => from).join("|")})/`, "g");
  for (const name of names) {
    const target = to.get(name);
    if (target) {
      await rename(path.join(folder, name), path.join(folder, target));
      const file = path.join(folder, target, "SKILL.md");
      await writeFile(file, frontmatter(await readFile(file, "utf8"), target, undefined));
    }
  }
  for (const name of names) {
    const root = path.join(folder, to.get(name) ?? name);
    for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue;
      const file = path.join(entry.parentPath, entry.name);
      const text = await readFile(file, "utf8");
      const next = text.replace(linked, (_whole, from: string) => `../${to.get(from)}/`);
      if (next !== text) await writeFile(file, next);
    }
  }
}

/**
 * The Skills `names` lists and those they link to, as `../other/…`, so a
 * Skill that sends its agent to another's file finds it.
 */
async function withLinked(folder: string, found: readonly string[], names: readonly string[]): Promise<string[]> {
  const chosen = new Set(names);
  const pending = [...names];
  for (let name = pending.pop(); name; name = pending.pop()) {
    const text = await readFile(path.join(folder, name, "SKILL.md"), "utf8");
    for (const other of found)
      if (!chosen.has(other) && text.includes(`../${other}/`)) {
        chosen.add(other);
        pending.push(other);
      }
  }
  return found.filter((name) => chosen.has(name));
}

/** The kinds of project a Skill's metadata limits it to; none means every kind. */
async function skillProjectTypes(folder: string): Promise<string[] | undefined> {
  try {
    return parseSkillMetadata(await readFile(path.join(folder, "SKILL.md"), "utf8")).projectTypes;
  } catch {
    return undefined;
  }
}

async function describe(folder: string, name: string, scope: SkillScope, record: SourceRecord | undefined): Promise<InstalledSkill | undefined> {
  let text: string;
  try {
    text = await readFile(path.join(folder, "SKILL.md"), "utf8");
  } catch {
    return undefined;
  }
  let description = "";
  let projectTypes: string[] | undefined;
  try {
    ({ description = "", projectTypes } = parseSkillMetadata(text));
  } catch {
    // Agents skip a Skill whose frontmatter isn't YAML; it is listed, to be removed or fixed.
  }
  const entries = await readdir(folder, { withFileTypes: true });
  const readme = entries.find((entry) => entry.isFile() && entry.name.toLowerCase() === "readme.md");
  const cover = entries.find((entry) => entry.isFile() && SKILL_COVER_FILE.test(entry.name))?.name
    ?? (readme ? await readmeImage(folder, readme.name) : undefined);
  return {
    name,
    description,
    scope,
    ...(record?.source ? { source: record.source } : {}),
    ...(record?.collection ? { collection: record.collection } : {}),
    ...(record?.installedAt ? { installedAt: record.installedAt } : {}),
    size: await folderBytes(folder),
    scripts: entries.some((entry) => entry.isDirectory() && entry.name === "scripts"),
    readme: Boolean(readme),
    ...(cover ? { cover } : {}),
    ...(projectTypes ? { projectTypes } : {}),
  };
}

/** The first image a README shows from inside its folder, as a path in it. */
async function readmeImage(folder: string, readme: string): Promise<string | undefined> {
  const text = await readFile(path.join(folder, readme), "utf8").catch(() => "");
  for (const match of text.matchAll(README_IMAGES)) {
    const link = (match[1] ?? match[2] ?? "").split(/[?#]/)[0]!;
    if (!link || /^[a-z][a-z0-9+.-]*:/i.test(link) || link.startsWith("/") || !IMAGE.test(link)) continue;
    let relative: string;
    try {
      relative = path.posix.normalize(decodeURIComponent(link).replace(/^\.\//, ""));
    } catch {
      continue;
    }
    if (relative.startsWith("..") || relative.split("/").some((part) => part.startsWith("."))) continue;
    const info = await lstat(path.join(folder, ...relative.split("/"))).catch(() => undefined);
    if (info?.isFile()) return relative;
  }
  return undefined;
}

async function folderBytes(folder: string): Promise<number> {
  const entries = await readdir(folder, { withFileTypes: true, recursive: true }).catch(() => []);
  let bytes = 0;
  for (const entry of entries)
    if (entry.isFile()) bytes += (await lstat(path.join(entry.parentPath, entry.name)).catch(() => undefined))?.size ?? 0;
  return bytes;
}

/**
 * A hash of a folder's files, by their paths, contents and whether they run,
 * and of its links, by where they point: what replacing the folder would lose.
 */
async function folderHash(folder: string): Promise<string> {
  const entries = await readdir(folder, { withFileTypes: true, recursive: true });
  const relative = (entry: Dirent) => path.relative(folder, path.join(entry.parentPath, entry.name)).split(path.sep).join("/");
  const kept = entries.filter((entry) => entry.isFile() || entry.isSymbolicLink()).map((entry) => ({ entry, file: relative(entry) }))
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  const hash = createHash("sha256");
  for (const { entry, file } of kept) {
    const at = path.join(folder, file);
    if (entry.isSymbolicLink()) hash.update(`${file}\0link\0${await readlink(at)}\n`);
    else {
      const runs = ((await lstat(at)).mode & 0o111) !== 0;
      hash.update(`${file}\0${runs ? "x" : "-"}\0${createHash("sha256").update(await readFile(at)).digest("hex")}\n`);
    }
  }
  return hash.digest("hex");
}

/** An archive's one top folder, as GitHub and many ZIPs wrap their files, or the folder itself. */
async function singleFolder(folder: string): Promise<string> {
  const entries = await readdir(folder, { withFileTypes: true });
  return entries.length === 1 && entries[0]!.isDirectory() ? path.join(folder, entries[0]!.name) : folder;
}

function exists(target: string): Promise<boolean> {
  return lstat(target).then(() => true, (cause: NodeJS.ErrnoException) => {
    if (cause.code === "ENOENT") return false;
    throw cause;
  });
}
