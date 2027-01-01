// The Skills entries (`omg skill …`), the only way the web UI reaches Skills. See library.ts.
import { createHash } from "node:crypto";
import { cleanUserPath, expandTilde, isWithinPath, nameProblem, relativePath, samePath } from "../core/relative.ts";
import { existsSync, type FSWatcher, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, watch } from "node:fs";
import { lstat, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { isSkillReadmeFile, rankLocalSkillReadmes, rankMarketSkillReadmes, SKILL_CATEGORY_IDS } from "@omg/protocol";
import { defineEntry } from "../core/entry.ts";
import { serveFile } from "../core/files.ts";
import type { EngineModule } from "../core/module.ts";
import { openFolder } from "../core/process.ts";
import { UPLOADS } from "../core/server.ts";
import { readStored, writeStored } from "../core/stored.ts";
import { editedSince } from "../core/watch.ts";
import { changeSettings, chosenSkill, claimStudioFolder, findProject, PROJECT_FILE, projectFileText, projectRoot, readProjectSettings } from "../project/paths.ts";
import { ProjectRegistry } from "../project/registry.ts";
import { DEFAULT_GITIGNORE } from "../project/templates.ts";
import { EngineError } from "../core/errors.ts";
import { imageMime, pictureType } from "../image/picture.ts";
import { GitHubAccount } from "../github/account.ts";
import { isValidRepositoryName } from "../github/commit.ts";
import { ReviewStore } from "../plugins/store.ts";
import { choose, copySkillClean, devLinkSkill, folderStats, hashSkillFolder, install, installedIds, type InstallExpectation, loadRecords, move, type Place, placeFolder, recordOf, recordsAt, relocateDevSkills, remove, setGlobalEnabled, setGlobalMode, stageMarketSkills, stageSource } from "./install.ts";
import { activeProjectPlugins, findLocalCover, globalSkills, listProjectOwnSkills, listSkills, PROJECT_SKILLS, readSkill as readSkillFile, readSkillText, resolveSkillFolder, type Skill, SKILL_COVER_MAX_BYTES, SKILL_NAME, SKILL_NAME_MAX } from "./library.ts";
import { cachedMarket, type MarketIndex, type MarketSkill, marketUrl, readMarket, readMarketReadme, resolveMarketAsset, resolveMarketAssetMap, withLinks } from "./market.ts";
import { type Collection, prepare, publish, type PublishCover, type PublishOptions, remoteCollectionSkills, slug } from "./publish.ts";
import { SKILL_STUDIO_NOTES, syncSkillAuthoringSkill } from "./authoring-skill.ts";
import { checkSkillFolder, discoverSkillDirs, scaffoldSkillFiles } from "./scaffold.ts";

/** The largest text file `skill_show` returns inline. */
const MAX_SHOWN = 512 * 1024;
/** The largest image file `skill_show` returns as a data URL preview. */
const MAX_IMAGE_SHOWN = 5 * 1024 * 1024;
const SKIPPED_DIRS = new Set(["__MACOSX", "node_modules"]);
const UTF8_STRICT = new TextDecoder("utf-8", { fatal: true });

/** A Skill's files, relative to its folder, without hidden ones; at most `max` (`SKILL.md` and `README*.md` reserved first). */
function filesOf(folder: string, max = 200): string[] {
  const found: string[] = [];
  const walk = (relative: string) => {
    let entries: { name: string; dir: boolean }[];
    try {
      entries = readdirSync(path.join(folder, relative), { withFileTypes: true })
        .filter((each) => !each.name.startsWith(".") && (!each.isDirectory() || !SKIPPED_DIRS.has(each.name)))
        .map((each) => ({ name: each.name, dir: each.isDirectory() }))
        .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    } catch {
      return;
    }
    const isReadme = (name: string) => relative === "" && isSkillReadmeFile(name);
    // Reserve `SKILL.md` first, then top-level `README*.md`, then remaining root files, then subdirectories,
    // so large folders or many root assets can never evict primary Skill docs.
    if (relative === "") {
      const skillEntry = entries.find((entry) => !entry.dir && entry.name === "SKILL.md");
      if (skillEntry && found.length < max) found.push(skillEntry.name);
      for (const entry of entries) {
        if (entry.dir || !isReadme(entry.name)) continue;
        if (found.length >= max) return;
        found.push(entry.name);
      }
    }
    for (const entry of entries) {
      if (entry.dir || (relative === "" && (entry.name === "SKILL.md" || isReadme(entry.name)))) continue;
      if (found.length >= max) return;
      found.push(path.join(relative, entry.name).split(path.sep).join("/"));
    }
    for (const entry of entries) {
      if (!entry.dir) continue;
      if (found.length >= max) return;
      walk(path.join(relative, entry.name));
    }
  };
  walk("");
  return found.sort();
}

/**
 * Reads a top-level Skill README if it is a regular non-symlink file inside `folderReal` within `MAX_SHOWN`
 * containing valid non-empty UTF-8 text without NUL bytes. Shared by `skill_show` and `project_skill` so
 * Installed and Skill Studio agree on which READMEs are readable.
 */
async function readLocalSkillReadme(folderReal: string, file: string): Promise<string | undefined> {
  if (!isSkillReadmeFile(file)) return undefined;
  try {
    const full = path.join(folderReal, file);
    const info = await lstat(full);
    if (info.isSymbolicLink() || !info.isFile() || info.size <= 0 || info.size > MAX_SHOWN) return undefined;
    if (!isWithinPath(folderReal, await realpath(full))) return undefined;
    const bytes = await readFile(full);
    if (bytes.length === 0 || bytes.length > MAX_SHOWN || bytes.includes(0)) return undefined;
    const text = UTF8_STRICT.decode(bytes);
    return text.trim() ? text : undefined;
  } catch {
    return undefined;
  }
}

/** Top-level `README*.md` files in `files` that pass `readLocalSkillReadme` inside `folderReal`. */
async function readableReadmesOf(folderReal: string, files: readonly string[]): Promise<string[]> {
  const readable: string[] = [];
  for (const file of files) {
    if (!isSkillReadmeFile(file)) continue;
    if ((await readLocalSkillReadme(folderReal, file)) !== undefined) readable.push(file);
  }
  return readable;
}

/** A folder's names, or none when it isn't there. */
const readdirSafe = (folder: string) => {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
};

/** Where each chat's agent gets its Skills copied: scoped by `(project, chat)` when `project` is given so duplicate chat IDs across projects never collide. */
export const stagingFolder = (home: string, chat: string, project?: string) => {
  const key = project ? `${chat}-${createHash("sha256").update(project).digest("hex").slice(0, 12)}` : chat;
  return path.join(home, "chat-skills", key);
};

const SCOPE_WORDS: Record<Skill["scope"], string> = { builtin: "comes with OhMyGame", plugin: "comes with a plugin", global: "every project", project: "this project" };
const LAB_FILE = "skill-lab.json";

export interface SkillLabCase {
  id: string;
  prompt: string;
  mode: "natural" | "direct";
  skill?: string;
  note?: string;
}

function readLabCases(root: string): SkillLabCase[] {
  const file = path.join(root, LAB_FILE);
  return readStored<SkillLabCase[]>(file, [], (value) => {
    if (value.version !== 1 || !Array.isArray(value.cases)) return undefined;
    return (value.cases as unknown[]).flatMap((each): SkillLabCase[] => {
      if (!each || typeof each !== "object") return [];
      const row = each as Record<string, unknown>;
      const id = typeof row.id === "string" && row.id.trim() ? row.id.trim().slice(0, 64) : undefined;
      const prompt = typeof row.prompt === "string" && row.prompt.trim() ? row.prompt.trim().slice(0, 4000) : undefined;
      const mode = row.mode === "direct" ? "direct" : "natural";
      if (!id || !prompt) return [];
      return [
        {
          id,
          prompt,
          mode,
          ...(typeof row.skill === "string" && row.skill.trim() ? { skill: row.skill.trim().slice(0, 64) } : {}),
          ...(typeof row.note === "string" && row.note.trim() ? { note: row.note.trim().slice(0, 500) } : {}),
        },
      ];
    });
  }).value;
}

function writeLabCases(root: string, cases: SkillLabCase[]): void {
  writeStored(path.join(root, LAB_FILE), { version: 1, cases });
}

/** Allocates a unique directory inside `<home>/skill-projects/` using atomic `mkdir`. */
function claimSkillStudioFolder(home: string, baseSlug: string): Promise<string> {
  const clean = baseSlug.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "skill";
  return claimStudioFolder(path.join(home, "skill-projects"), clean);
}

/** Resolves and validates a Skill folder or collection folder for `skill_check` and `skill_dev`. */
async function checkedSkillTarget(folder: string, cwd: string | undefined) {
  const target = path.resolve(cwd ?? process.cwd(), expandTilde(cleanUserPath(folder, cwd)));
  const info = await stat(target).catch(() => undefined);
  if (!info) throw new EngineError("not_found", `No folder ${target}`);
  if (!info.isDirectory()) throw new EngineError("invalid_input", `${target} is not a folder`);
  return { target, result: checkSkillFolder(await realpath(target)) };
}

/** Writes the standard Skill Studio project scaffold files (`ohmygame.json`, `AGENTS.md`, `.gitignore`, `ohmygame-skill`). */
export async function initSkillStudioBase(root: string): Promise<void> {
  await writeFile(path.join(root, PROJECT_FILE), projectFileText({ skill: "skills" }));
  await writeFile(path.join(root, ".gitignore"), `${DEFAULT_GITIGNORE}sandbox/.ohmygame/\n`);
  await writeFile(path.join(root, "AGENTS.md"), `# This project\n\n${SKILL_STUDIO_NOTES}\n`);
  await syncSkillAuthoringSkill(root, { create: true });
  await mkdir(path.join(root, "skills"), { recursive: true });
  const sandboxDir = path.join(root, "sandbox");
  await mkdir(sandboxDir, { recursive: true });
  await writeFile(path.join(sandboxDir, PROJECT_FILE), projectFileText({ sandbox: true }));
}

export function skillsModule(): EngineModule {
  return ({ home, catalog, config, log, publish: emit, onRelease, plugins, route }) => {
    const notifyChanged = (project?: string) => emit("skills.changed", project ? { project } : {});
    // GET /v1/skill-cover?name=<skill>[&scope=<scope>][&plugin=<plugin>][&root=<project>][&v=<rev>]: local cover.{webp,png,jpg,jpeg}
    // for an installed or project Skill, streamed with ETag/immutable caching and strict containment checks.
    route("skill-cover", async (url, response, request) => {
      const notFound = (message: string) => {
        const body = Buffer.from(message);
        response.writeHead(404, { "content-type": "text/plain; charset=utf-8", "content-length": body.length, "cache-control": "no-store" });
        response.end(body);
      };
      const name = url.searchParams.get("name") ?? "";
      const scope = url.searchParams.get("scope") ?? "";
      const plugin = url.searchParams.get("plugin") ?? "";
      const root = url.searchParams.get("root") ?? "";
      if (!name) return notFound("Missing Skill name");
      if (scope && scope !== "builtin" && scope !== "plugin" && scope !== "global" && scope !== "project") {
        return notFound("Unknown Skill scope");
      }
      if (scope === "project" && !root) return notFound("Missing project root");
      if (root) {
        const known = (await ProjectRegistry.for(home).has(root)) && existsSync(path.join(root, PROJECT_FILE));
        if (!known) return notFound("Not a known project");
      }
      const folder = resolveSkillFolder(
        home,
        {
          name,
          ...(scope ? { scope: scope as Skill["scope"] } : {}),
          ...(plugin ? { plugin } : {}),
          ...(root ? { root } : {}),
        },
        plugins.snapshot(),
      );
      if (!folder) return notFound("No such Skill");
      const cover = findLocalCover(folder);
      if (!cover) return notFound("No cover");
      const version = url.searchParams.get("v");
      const query = version ? `?v=${encodeURIComponent(version)}` : "";
      await serveFile(folder, `/${encodeURIComponent(cover.file)}${query}`, response, {
        cacheable: true,
        headers: { "content-security-policy": "default-src 'none'; sandbox", "x-content-type-options": "nosniff" },
        request,
      });
    });
    const reviews = new ReviewStore("Skill");
    const watchers = new Map<string, () => void>();
    const unwatchDev = (name: string) => {
      watchers.get(name)?.();
      watchers.delete(name);
    };
    const watchDev = (name: string, root: string) => {
      unwatchDev(name);
      if (!existsSync(root)) return;
      let timer: NodeJS.Timeout | undefined;
      let stopped = false;
      const edited = editedSince(root);
      let watcher: FSWatcher;
      try {
        watcher = watch(root, { recursive: true }, (event, file) => {
          if (stopped) return;
          if (file) {
            const parts = file.split(/[\\/]/);
            if (parts.some((part) => part.startsWith(".") || part === "node_modules") || !edited(event, file)) return;
          }
          clearTimeout(timer);
          timer = setTimeout(() => {
            if (!stopped) notifyChanged();
          }, 250);
          timer.unref();
        });
      } catch (cause) {
        log(`skill ${name}: watch ${root} failed: ${cause instanceof Error ? cause.message : String(cause)}`);
        return;
      }
      const stopWatch = () => {
        if (stopped) return;
        stopped = true;
        clearTimeout(timer);
        watcher.close();
      };
      watcher.on("error", (cause) => {
        log(`skill ${name}: watching ${root} stopped: ${cause.message}`);
        stopWatch();
        if (watchers.get(name) === stopWatch) watchers.delete(name);
      });
      watchers.set(name, stopWatch);
    };
    // Boot watchers for previously dev-linked Skills.
    for (const [name, record] of Object.entries(recordsAt(home, { scope: "global" }))) {
      if (record.dev && existsSync(record.source)) watchDev(name, record.source);
    }
    onRelease(
      (root) => {
        // Release watchers inside `root` before rename/removal so Windows doesn't hold directory handles.
        const globals = recordsAt(home, { scope: "global" });
        for (const [name, record] of Object.entries(globals)) {
          if (record.dev && isWithinPath(root, record.source)) unwatchDev(name);
        }
        return undefined;
      },
      {
        moved: (from, to) => {
          const moved = relocateDevSkills(home, from, to);
          const globals = recordsAt(home, { scope: "global" });
          for (const name of moved) {
            const source = globals[name]?.source;
            if (source && existsSync(source)) watchDev(name, source);
          }
          if (moved.length) notifyChanged();
        },
      },
    );
    /** Every project's Skills, or with `project`, the project's own; a project needs a folder inside one. */
    const placeOf = async (project: boolean | undefined, cwd: string | undefined): Promise<Place> => {
      if (!project) return { scope: "global" };
      const root = cwd ? await findProject(cwd) : undefined;
      if (!root) throw new EngineError("invalid_input", "--project needs a folder inside a project", { next: "omg skill add <source> (for every project)" });
      return { scope: "project", root };
    };
    /** A Skill with its local cover metadata, install provenance, dev/mode flags, and any newer market version in the cached index. */
    const withRecords = (root: string | undefined, marketSkills?: Map<string, MarketSkill>, places = loadRecords(home).value.places) => {
      const globalPlace = places.global;
      const projectPlace = root ? places[root] : undefined;
      return (skill: Skill) => {
        const localCover = findLocalCover(skill.folder);
        const base = localCover ? { ...skill, cover: localCover.file, coverVersion: localCover.version } : skill;
        const record = skill.scope === "global" ? globalPlace?.[skill.name] : skill.scope === "project" ? projectPlace?.[skill.name] : undefined;
        const marketEntry = record?.id && record.version ? marketSkills?.get(record.id) : undefined;
        const latest = marketEntry?.release.version;
        const update = latest && latest !== record!.version ? latest : undefined;
        return record
          ? {
              ...base,
              source: record.source,
              ...(record.dev ? { dev: true as const } : {}),
              ...(skill.scope === "global" ? { mode: record.mode === "on-demand" ? ("on-demand" as const) : ("always" as const) } : {}),
              ...(record.at ? { installedAt: record.at } : {}),
              ...(record.id ? { id: record.id, version: record.version } : {}),
              ...(update ? { update } : {}),
              ...(update && marketEntry?.displayVersion ? { updateDisplayVersion: marketEntry.displayVersion } : {}),
              ...(update && marketEntry?.updatedAt ? { updateAt: marketEntry.updatedAt } : {}),
            }
          : base;
      };
    };
    const cachedMarketSkills = (): Map<string, MarketSkill> => {
      const cached = cachedMarket(home, marketUrl(config.get("skills.url").value));
      return new Map((cached?.skills ?? []).map((each) => [each.id, each]));
    };
    const where = (place: Place) => (place.scope === "global" ? "for every project" : `in ${path.basename(place.root)}`);
    /** The market's index, when it is on and can be read; for telling a market id from a GitHub repository. */
    const market = async () => {
      const url = marketUrl(config.get("skills.url").value);
      return url ? (await readMarket(home, url).catch(() => undefined))?.index : undefined;
    };
    /** The Skills `skill_publish` names, checked to be the person's own, and the collection and publish options they go with. */
    const publishing = async (
      input: { names: string[]; project?: boolean; folder?: string; repository?: string; title?: string; description?: string; cover?: string; categories?: string[] },
      cwd: string | undefined,
    ): Promise<{ skills: { name: string; folder: string }[]; collection: Collection | undefined; options: PublishOptions; others: string[]; studioRoot?: string }> => {
      const explicitFolder = input.folder ? path.resolve(cwd ?? process.cwd(), expandTilde(input.folder)) : undefined;
      const probeDir = explicitFolder ?? (!input.project ? cwd : undefined);
      const candidateStudio = !input.project && probeDir ? await findProject(probeDir) : undefined;
      const studioSkills = candidateStudio ? await chosenSkill(candidateStudio) : undefined;
      const matchesStudio = Boolean(
        studioSkills &&
          (!explicitFolder || samePath(explicitFolder, studioSkills) || isWithinPath(studioSkills, explicitFolder)),
      );
      const studioRoot = matchesStudio ? candidateStudio : undefined;
      const customFolder = explicitFolder ?? (matchesStudio ? studioSkills : undefined);
      let folder: string;
      let place: Place | undefined;
      if (customFolder) {
        if (!existsSync(customFolder)) throw new EngineError("not_found", `No folder ${customFolder}`);
        folder = customFolder;
      } else {
        place = await placeOf(input.project, cwd);
        folder = placeFolder(home, place);
      }
      const discovered = new Map(discoverSkillDirs(folder).map((dir) => [path.basename(dir), dir]));
      const skills = input.names.map((name) => {
        const skillDir = discovered.get(name) ?? path.join(folder, name);
        if (!existsSync(path.join(skillDir, "SKILL.md")) || !readSkillFile(skillDir)) {
          throw new EngineError("not_found", `No Skill ${name} ${place ? where(place) : `in ${folder}`}`, { next: input.project ? "omg skill list" : "omg skill list (--project for this project's own)" });
        }
        if (place) {
          const source = recordOf(home, place, name)?.source;
          if (source?.startsWith("market:") || source?.startsWith("github:")) {
            throw new EngineError("invalid_input", `${name} came from ${source.startsWith("market:") ? "the Skills market" : "someone's GitHub repository"}; only your own Skills can be published`);
          }
        }
        return { name, folder: skillDir };
      });
      let cover: PublishCover | undefined;
      if (input.cover) {
        const data = /^data:image\/(?:png|jpeg|webp);base64,/.exec(input.cover);
        let bytes: Buffer;
        try {
          bytes = data ? Buffer.from(input.cover.slice(data[0].length), "base64") : readFileSync(path.resolve(cwd ?? process.cwd(), input.cover));
        } catch {
          throw new EngineError("not_found", `No picture ${input.cover}`);
        }
        const type = pictureType(bytes);
        if (!type || bytes.length > SKILL_COVER_MAX_BYTES) throw new EngineError("invalid_input", "A cover is a PNG, JPEG or WebP picture of up to 5 MB");
        cover = { bytes, extension: type };
      }
      const options: PublishOptions = {
        ...(cover ? { cover } : {}),
        ...(input.categories?.length ? { categories: input.categories } : {}),
      };
      const others = [...new Set([...discovered.keys(), ...readdirSafe(folder)])];
      if (skills.length === 1) return { skills, collection: undefined, options, others, ...(studioRoot ? { studioRoot } : {}) };
      if (!input.repository || !isValidRepositoryName(input.repository)) throw new EngineError("invalid_input", "Name the repository the collection goes in (--repository; letters, digits, '.', '-' and '_')");
      return {
        skills,
        collection: { repository: input.repository, title: input.title ?? "", description: input.description ?? "" },
        options,
        others,
        ...(studioRoot ? { studioRoot } : {}),
      };
    };
    const formatUnlisted = (unlisted: readonly { name: string; id: string }[]) =>
      unlisted.length === 1
        ? `${unlisted[0]!.name} (${unlisted[0]!.id}) is no longer listed in the Skills market.`
        : `No longer listed in the Skills market: ${unlisted.map((each) => `${each.name} (${each.id})`).join(", ")}.`;
    const noSkillUpdates = (
      requested: readonly string[] | undefined,
      place: Place,
      unlisted: readonly { name: string; id: string }[] = [],
      checkedCount = 0,
    ) => {
      if (unlisted.length) {
        const text =
          requested?.length === 1 || checkedCount === 0
            ? formatUnlisted(unlisted)
            : `No updates available for listed market Skills ${where(place)}. ${formatUnlisted(unlisted)}`;
        return {
          text,
          data: { updated: [] as { name: string; id: string; from: string; to: string }[], unlisted: [...unlisted] },
        };
      }
      const text =
        requested?.length === 1
          ? `${requested[0]} is already up to date.`
          : requested?.length
            ? `${requested.join(", ")} are already up to date.`
            : `All market Skills ${where(place)} are up to date.`;
      return {
        text,
        data: { updated: [] as { name: string; id: string; from: string; to: string }[] },
      };
    };
    const safeHashFolder = (folder: string): string | undefined => {
      try {
        return hashSkillFolder(folder);
      } catch {
        return undefined;
      }
    };
    /** Finds market-installed Skills in `place` that differ from the live market index, plus any newly linked dependencies. */
    const outdated = async (input: { name?: string; names?: string[]; project?: boolean }, cwd: string | undefined) => {
      if (input.name && input.names?.length) {
        throw new EngineError("invalid_input", "Pass either name or names, not both.");
      }
      const place = await placeOf(input.project, cwd);
      const url = marketUrl(config.get("skills.url").value);
      if (!url) throw new EngineError("unavailable", "The Skills market is turned off (skills.url is off).");
      const read = await readMarket(home, url, true);
      if (read.saved) throw new EngineError("unavailable", `The Skills market can't be reached: ${read.problem}`, { retryable: true });
      const byId = new Map(read.index.skills.map((skill) => [skill.id, skill]));
      const all = recordsAt(home, place);
      const rootFolder = placeFolder(home, place);
      const requested = input.names?.length ? [...input.names].sort() : input.name ? [input.name] : undefined;
      if (requested) {
        for (const target of requested) {
          if (!all[target]?.id || !existsSync(path.join(rootFolder, target, "SKILL.md"))) {
            throw new EngineError("not_found", `No market Skill ${target} ${where(place)}`, { next: "omg skill list" });
          }
        }
      }
      const names = requested ?? Object.keys(all).sort();
      const unlisted: { name: string; id: string }[] = [];
      let checkedCount = 0;
      const rawItems = names.flatMap((name) => {
        const record = all[name];
        const folder = path.join(rootFolder, name);
        if (!record?.id || !record.version || !existsSync(path.join(folder, "SKILL.md"))) return [];
        const listed = byId.get(record.id);
        if (!listed) {
          unlisted.push({ name, id: record.id });
          return [];
        }
        checkedCount++;
        if (listed.release.version === record.version) return [];
        const localSha256 = safeHashFolder(folder);
        const modified = !record.sha256 || !localSha256 || localSha256 !== record.sha256;
        const localMeta = readSkillFile(folder);
        return [{ name, folder, record, listed, localSha256, modified, fromDisplayVersion: localMeta?.displayVersion }];
      });
      const plannedDeps = new Set(rawItems.map((item) => item.name));
      const items = rawItems.map((item) => {
        const linked = withLinks(read.index, [item.listed.id]).slice(1);
        const addedDeps: MarketSkill[] = [];
        const blockedDeps: string[] = [];
        for (const dep of linked) {
          if (plannedDeps.has(dep.name)) continue;
          const depFolder = path.join(rootFolder, dep.name);
          if (!existsSync(depFolder)) {
            addedDeps.push(dep);
            plannedDeps.add(dep.name);
          } else if (all[dep.name]?.id !== dep.id) {
            blockedDeps.push(dep.name);
          }
        }
        return { ...item, addedDeps, blockedDeps };
      });
      return { place, requested, items, unlisted, checkedCount };
    };
    const updateFingerprint = (
      place: Place,
      items: readonly {
        name: string;
        record: { id?: string; version?: string };
        listed: MarketSkill;
        localSha256?: string;
        addedDeps: readonly MarketSkill[];
      }[],
    ) =>
      createHash("sha256")
        .update(
          JSON.stringify({
            place: place.scope === "global" ? "global" : place.root,
            items: items.map((item) => ({
              name: item.name,
              id: item.record.id,
              from: item.record.version,
              to: item.listed.release.version,
              localSha256: item.localSha256 ?? null,
              addedDeps: item.addedDeps.map((dep) => `${dep.id}@${dep.release.version}`),
            })),
          }),
        )
        .digest("hex");
    const addInput = Type.Object({
      source: Type.String({ minLength: 1, description: "A folder or .zip, a market Skill (publisher/name), or GitHub: owner/repo[@tag], github:owner/repo, or a github.com address" }),
      project: Type.Optional(Type.Boolean({ description: "Install into this project's .agents/skills instead of for every project" })),
      names: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Only these of the source's Skills" })),
      replace: Type.Optional(Type.Boolean({ description: "Replace a Skill of the same name there" })),
    });
    // Copies left by agents of an engine that stopped; each agent stages its own again when it starts.
    rmSync(path.join(home, "chat-skills"), { recursive: true, force: true });
    catalog.register(
      defineEntry({
        name: "skill_list",
        command: ["skill", "list"],
        summary: "List the Skills agents get here: OhMyGame's own, installed plugins', the ones for every project and this project's",
        description: "A project's own Skills are in .agents/skills; one of the same name hides the one for every project, which hides a plugin's, and the project's ohmygame.json can turn any but its own off. Outside a project, all but a project's own.",
        risk: "read",
        scope: "global",
        input: Type.Object({ everywhere: Type.Optional(Type.Boolean({ description: "Also each known project's own Skills, by project" })) }),
        run: async (input, context) => {
          const project = context.cwd ? await findProject(context.cwd) : undefined;
          const marketSkills = cachedMarketSkills();
          const places = loadRecords(home).value.places;
          const rawSkills = listSkills(home, project, plugins.snapshot());
          const skills = rawSkills.map(withRecords(project, marketSkills, places));
          // The Skills page: every known game project's own Skills, beside the ones for all of them.
          // Plugin and Skill Studio workspaces hold internal meta-skills (`ohmygame-plugin`, `ohmygame-skill`) that aren't game skills.
          const sharedNames = input.everywhere ? new Set(rawSkills.filter((skill) => skill.scope !== "project").map((skill) => skill.name)) : undefined;
          const projects = input.everywhere
            ? (await ProjectRegistry.for(home).list({ visuals: false })).flatMap(({ name, title, root, missing, kind }) => {
                if (missing || kind !== "game") return [];
                const own = listProjectOwnSkills(root, sharedNames!).map(withRecords(root, marketSkills, places));
                return own.length ? [{ name, ...(title ? { title } : {}), root, skills: own }] : [];
              })
            : undefined;
          const text = skills.length
            ? skills
                .map((skill) => {
                  const where =
                    (skill.plugin ? `comes with the plugin ${skill.plugin}` : SCOPE_WORDS[skill.scope]) +
                    (skill.dev ? ", dev" : "") +
                    (skill.agents.length === 1 && skill.agents[0] === "claude" ? ", Claude Code only" : "");
                  const off =
                    skill.off === "disabled"
                      ? " (disabled)"
                      : skill.off === "turned-off"
                        ? " (off here)"
                        : skill.off === "on-demand"
                          ? " (on-demand)"
                          : skill.off === "unstarred"
                            ? " (plugin not starred here)"
                            : skill.off === "shadowed"
                              ? " (this project's own of the name instead)"
                              : skill.scope === "global" && skill.mode === "on-demand"
                                ? " (on-demand)"
                                : "";
                  return `${skill.name}  ${where}${off}${skill.description ? `\n  ${skill.description}` : ""}`;
                })
                .join("\n")
            : "No Skills.";
          const elsewhere = projects?.length ? `\n\n${projects.map((each) => `${each.name}: ${each.skills.map((skill) => skill.name).join(", ")}`).join("\n")}` : "";
          return { text: text + elsewhere, data: { skills, ...(project ? { project } : {}), ...(projects ? { projects } : {}) } };
        },
      }),
      defineEntry({
        name: "skill_move",
        command: ["skill", "move"],
        summary: "Move a Skill between this project's own and the ones for every project (or adopt a .claude/skills Skill into .agents/skills)",
        description: "--to global makes this project's Skill (in .agents/skills) one for every project; --to project makes one for every project only this project's; --to agents copies a Claude-only .claude/skills Skill into .agents/skills so every agent in this project gets it. One of the name there already is replaced only with --replace.",
        risk: "write",
        scope: "project",
        positional: ["name"],
        input: Type.Object({
          name: Type.String({ minLength: 1 }),
          to: Type.Union([Type.Literal("global"), Type.Literal("project"), Type.Literal("agents")], { description: "global: for every project; project: this project's own; agents: copy .claude/skills into .agents/skills" }),
          replace: Type.Optional(Type.Boolean({ description: "Replace a Skill of the same name there" })),
        }),
        preview: async (input, context) => {
          const project = await placeOf(true, context.cwd);
          const name = project.scope === "project" ? path.basename(project.root) : "";
          const text =
            input.to === "agents"
              ? `Copy ${input.name} from ${name}'s .claude/skills into .agents/skills so every agent can use it`
              : input.to === "global"
                ? `Make ${input.name}, ${name}'s own, a Skill for every project (${path.join(placeFolder(home, { scope: "global" }), input.name)})`
                : `Make ${input.name}, a Skill for every project, only ${name}'s (${path.join(placeFolder(home, project), input.name)})`;
          return { text, data: { name: input.name, to: input.to } };
        },
        run: async (input, context) => {
          const project = await placeOf(true, context.cwd);
          if (input.to === "agents" && project.scope === "project") {
            const source = path.join(project.root, ".claude", "skills", input.name);
            if (!SKILL_NAME.test(input.name) || !existsSync(path.join(source, "SKILL.md"))) {
              throw new EngineError("not_found", `No Claude-only Skill ${input.name} in ${path.basename(project.root)}/.claude/skills`);
            }
            const target = path.join(project.root, PROJECT_SKILLS, input.name);
            if (existsSync(target) && !input.replace) throw new EngineError("conflict", `${input.name} is already in .agents/skills`, { next: "add --replace to replace it" });
            await copySkillClean(source, target, input.name);
            notifyChanged(project.root);
            return { text: `Copied ${input.name} to .agents/skills so every agent in this project can use it.`, data: { name: input.name, to: "agents", folder: target } };
          }
          const [from, to] = input.to === "global" ? [project, { scope: "global" } as Place] : [{ scope: "global" } as Place, project];
          const folder = await move(home, from, to, input.name, input.replace ?? false);
          notifyChanged();
          return { text: input.to === "global" ? `${input.name} is a Skill for every project now` : `${input.name} is only this project's now`, data: { name: input.name, to: input.to, folder } };
        },
      }),
      defineEntry({
        name: "skill_publish",
        command: ["skill", "publish"],
        summary: "Publish your own Skills to the Skills market from your GitHub account",
        description:
          "One Skill goes to the public repository <your GitHub login>/<name>; several go together as a collection in --repository, with --title (and --description, --cover). The repository gets the ohmygame-skill topic and a release; the market lists it as <login>/<name> in about half an hour. Publishing again unchanged does nothing. Only Skills you made or added from your own files, not ones from the market or GitHub. Needs omg github login.",
        risk: "public",
        scope: "global",
        positional: ["names"],
        input: Type.Object({
          names: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 100, uniqueItems: true, description: "The Skills" }),
          project: Type.Optional(Type.Boolean({ description: "This project's own, in .agents/skills, instead of the ones for every project" })),
          folder: Type.Optional(Type.String({ minLength: 1, description: "Source folder containing Skills to publish (for example a Skill Studio's skills/)" })),
          repository: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: "For several: the repository the collection goes in" })),
          title: Type.Optional(Type.String({ maxLength: 200, description: "For several: the collection's title, shown on the market" })),
          description: Type.Optional(Type.String({ maxLength: 1000, description: "For several: a paragraph about the collection" })),
          cover: Type.Optional(Type.String({ minLength: 1, description: "Optional PNG, JPEG or WebP cover picture (a file, or a data: URL), up to 5 MB" })),
          categories: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 5, uniqueItems: true, description: "Market category ids written into SKILL.md metadata.ohmygame-categories" })),
        }),
        preview: async (input, context) => {
          const login = GitHubAccount.for(home).view().login;
          if (!login) throw new EngineError("auth_required", "Sign in to GitHub first", { next: "omg github login" });
          const { skills, collection, options, others } = await publishing(input, context.cwd);
          const { files } = prepare(skills, collection, others, options);
          const repository = `github.com/${login}/${collection?.repository ?? skills[0]!.name}`;
          const id = `${login.toLowerCase()}/${collection ? slug(collection.repository) : skills[0]!.name}`;
          const what = collection ? `the collection "${collection.title.trim()}" (${skills.map((skill) => skill.name).join(", ")})` : skills[0]!.name;
          const marketKnown = cachedMarket(home, marketUrl(config.get("skills.url").value))?.categories.map((each) => each.id) ?? [];
          const knownCategories = new Set([...SKILL_CATEGORY_IDS, ...marketKnown]);
          const hasDiscoverCategory = skills.some((skill) => {
            const targetPath = collection ? `skills/${skill.name}/SKILL.md` : "SKILL.md";
            const file = files.find((each) => each.path === targetPath);
            const parsed = file ? readSkillText(file.bytes.toString("utf8")) : undefined;
            return Boolean(parsed?.categories?.some((cat) => knownCategories.has(cat)));
          });
          const categoryNote = hasDiscoverCategory
            ? ""
            : ` Note: no Discover categories are set; add metadata.ohmygame-categories or pass --categories (${[...knownCategories].join(", ")}) so it isn't listed under "More".`;
          const remoteMembers = collection
            ? await GitHubAccount.for(home)
                .session((github) => remoteCollectionSkills(github, login, collection.repository))
                .catch((cause) => {
                  log(`skill_publish preview: could not inspect ${login}/${collection.repository}: ${cause instanceof Error ? cause.message : String(cause)}`);
                  return undefined;
                })
            : undefined;
          const chosenNames = new Set(skills.map((skill) => skill.name));
          const removing = (remoteMembers ?? []).filter((each) => !chosenNames.has(each));
          const removeNote = removing.length
            ? ` Note: ${removing.join(", ")} will be removed from the published collection on GitHub.`
            : "";
          return {
            text: `Publish ${what} to the public repository ${repository} (${files.length} file${files.length === 1 ? "" : "s"}) with a release; the Skills market lists it as ${id} in about half an hour.${removeNote}${categoryNote}`,
            data: {
              login,
              repository: `https://${repository}`,
              id,
              names: skills.map((skill) => skill.name),
              files: files.length,
              ...(removing.length ? { removing } : {}),
            },
          };
        },
        run: async (input, context) => {
          const { skills, collection, options, others, studioRoot } = await publishing(input, context.cwd);
          const published = await GitHubAccount.for(home).session((github) => publish(github, skills, collection, others, options));
          let warning: string | undefined;
          if (collection && studioRoot) {
            try {
              await changeSettings(studioRoot, (settings) => {
                settings.collection = {
                  repository: collection.repository,
                  ...(collection.title.trim() ? { title: collection.title.trim() } : {}),
                  ...(collection.description.trim() ? { description: collection.description.trim() } : {}),
                  skills: skills.map((each) => each.name).sort(),
                };
              });
            } catch (cause) {
              const message = cause instanceof Error ? cause.message : String(cause);
              log(`skill_publish: failed to save collection settings in ${studioRoot}: ${message}`);
              warning = `Published to GitHub, but could not save collection settings to ohmygame.json (${message}).`;
            }
          }
          const text = published.unchanged
            ? `${published.id} hasn't changed since its last release (${published.repository}).`
            : `Published ${published.id}${published.tag ? ` (${published.tag})` : ""}: ${published.release}. The Skills market lists it in about half an hour.`;
          return {
            text: warning ? `${text}\nNote: ${warning}` : text,
            data: warning ? { ...published, warning } : published,
          };
        },
      }),
      defineEntry({
        name: "skill_market",
        command: ["skill", "market"],
        summary: "List the Skills market's Skills and collections, which `omg skill add <publisher/name>` installs",
        description: "OhMyGame's Skills market (skills.url; off turns it off): official Skills and the community's from GitHub, by category. The last one read is cached for 5 minutes (revalidated via ETag), and reused with a notice when the market can't be reached. Pictures are addresses on the market's own host.",
        risk: "read",
        scope: "global",
        input: Type.Object({ refresh: Type.Optional(Type.Boolean({ description: "Read the market again now" })) }),
        run: async (input) => {
          const url = marketUrl(config.get("skills.url").value);
          if (!url) return { text: "The Skills market is turned off (skills.url is off).", data: { off: true } };
          const read = await readMarket(home, url, input.refresh ?? false);
          // Pictures and optional README docs only from the market's own host, as its archives.
          const origin = new URL(url).origin;
          const sameOrigin = (file: unknown) => resolveMarketAsset(file, read.from, origin);
          const resolveAssets = <T extends { cover?: string; motion?: string; readme?: string; readmes?: Record<string, string> }>(item: T): T => {
            const { cover, motion, readme, readmes, ...rest } = item;
            const still = sameOrigin(cover);
            const moving = sameOrigin(motion);
            const doc = sameOrigin(readme);
            const docs = resolveMarketAssetMap(readmes, read.from, origin);
            return {
              ...rest,
              ...(still ? { cover: still } : {}),
              ...(moving ? { motion: moving } : {}),
              ...(doc ? { readme: doc } : {}),
              ...(docs ? { readmes: docs } : {}),
            } as T;
          };
          const index: MarketIndex = { ...read.index, collections: read.index.collections.map(resolveAssets), skills: read.index.skills.map(resolveAssets) };
          const installed = installedIds(home);
          const lines = index.skills.map((skill) => `${skill.id}${installed.has(skill.id) ? " (installed)" : ""}  ${skill.description}`);
          const note = read.saved ? [`The market can't be reached (${read.problem}); this is the one read last.`] : [];
          return {
            text: [...note, ...(lines.length ? lines : ["The market has no Skills."])].join("\n"),
            data: { ...index, installed: [...installed].filter((id) => index.skills.some((skill) => skill.id === id)), ...(read.saved ? { saved: true, problem: read.problem } : {}) },
          };
        },
      }),
      defineEntry({
        name: "skill_readme",
        command: ["skill", "readme"],
        agents: false,
        summary: "Read a market Skill or collection's README through the engine",
        description: "Reads a Skills market entry's README (matching --locale when a localized copy exists) from the market's own host, using the engine's proxy and cache.",
        risk: "read",
        scope: "global",
        positional: ["id"],
        input: Type.Object({
          id: Type.String({ minLength: 1, description: "Market Skill or collection id (`publisher/name`)" }),
          kind: Type.Optional(Type.Union([Type.Literal("skill"), Type.Literal("collection")], { description: "Disambiguate when a collection and a Skill share an id" })),
          locale: Type.Optional(Type.String({ minLength: 1, maxLength: 32, description: "Preferred locale tag (e.g. zh-CN); falls back to the default README" })),
        }),
        run: async (input) => {
          const url = marketUrl(config.get("skills.url").value);
          if (!url) throw new EngineError("unavailable", "The Skills market is turned off (skills.url is off).");
          const read = await readMarket(home, url);
          const origin = new URL(url).origin;
          const collection = input.kind !== "skill" ? read.index.collections.find((each) => each.id === input.id) : undefined;
          const skill = input.kind !== "collection" ? read.index.skills.find((each) => each.id === input.id) : undefined;
          const target = input.kind === "collection"
            ? (collection ? { kind: "collection" as const, entry: collection } : undefined)
            : input.kind === "skill"
              ? (skill ? { kind: "skill" as const, entry: skill } : undefined)
              : skill
                ? { kind: "skill" as const, entry: skill }
                : collection
                  ? { kind: "collection" as const, entry: collection }
                  : undefined;
          if (!target) throw new EngineError("not_found", `The Skills market has no ${input.kind ?? "entry"} ${input.id}`, { next: "omg skill market" });
          const safeReadme = resolveMarketAsset(target.entry.readme, read.from, origin);
          const safeReadmes = resolveMarketAssetMap(target.entry.readmes, read.from, origin);
          const candidates = rankMarketSkillReadmes(
            {
              ...(safeReadme ? { readme: safeReadme } : {}),
              ...(safeReadmes ? { readmes: safeReadmes } : {}),
            },
            input.locale,
          );
          if (!candidates.length) return { text: "", data: { id: input.id, kind: target.kind } };
          let picked = candidates[0]!;
          let readme: string | undefined;
          for (const candidate of candidates) {
            const loaded = await readMarketReadme(candidate.file, origin);
            if (loaded !== undefined) {
              picked = candidate;
              readme = loaded;
              break;
            }
          }
          return {
            text: readme ?? "",
            data: {
              id: input.id,
              kind: target.kind,
              url: picked.file,
              ...(readme !== undefined ? { readme } : {}),
              ...(readme !== undefined && picked.locale ? { locale: picked.locale } : {}),
            },
          };
        },
      }),
      defineEntry({
        name: "skill_show",
        command: ["skill", "show"],
        summary: "Show a Skill's SKILL.md and its files",
        description: "The Skill of that name here: the one in effect, or with --scope the one from there (builtin, plugin, global or project).",
        risk: "read",
        scope: "global",
        positional: ["name"],
        input: Type.Object({
          name: Type.String({ minLength: 1 }),
          scope: Type.Optional(Type.Union([Type.Literal("builtin"), Type.Literal("plugin"), Type.Literal("global"), Type.Literal("project")], { description: "Where it comes from, when there are several of the name" })),
          plugin: Type.Optional(Type.String({ minLength: 1, description: "Plugin name, when reading a plugin's Skill" })),
          file: Type.Optional(Type.String({ minLength: 1, description: "One of its text files instead of SKILL.md, as listed" })),
          locale: Type.Optional(Type.String({ minLength: 1, maxLength: 32, description: "Preferred locale tag for localized README.<locale>.md" })),
        }),
        run: async (input, context) => {
          const project = context.cwd ? await findProject(context.cwd) : undefined;
          const named = listSkills(home, project, plugins.snapshot()).filter((skill) => skill.name === input.name && (!input.scope || skill.scope === input.scope) && (!input.plugin || skill.plugin === input.plugin));
          const skill = named.find((each) => each.on) ?? named[0];
          if (!skill) throw new EngineError("not_found", `No Skill ${input.name}${input.scope ? ` (${input.scope})` : ""} here`, { next: "omg skill list" });
          const files = filesOf(skill.folder);
          const file = input.file ?? "SKILL.md";
          if (!files.includes(file)) throw new EngineError("not_found", `${skill.name} has no ${file}`, { next: `omg skill show ${skill.name}` });
          const folderReal = await realpath(skill.folder);
          const targetReal = await realpath(path.join(skill.folder, file));
          if (!isWithinPath(folderReal, targetReal)) {
            throw new EngineError("invalid_input", `${file} points outside ${skill.name}`);
          }
          const targetSize = (await stat(targetReal)).size;
          // Skip reading oversized binary files into memory when they exceed both text and image inline caps.
          const bytes = targetSize <= MAX_IMAGE_SHOWN ? await readFile(targetReal) : undefined;
          // Text a page can show: not too large, and no NUL byte (a picture, an archive).
          const text = bytes && bytes.length <= MAX_SHOWN && !bytes.includes(0) ? bytes.toString("utf8") : undefined;
          const mime = text === undefined && bytes && bytes.length <= MAX_IMAGE_SHOWN ? imageMime(bytes) : undefined;
          const image = mime && bytes ? `data:${mime};base64,${bytes.toString("base64")}` : undefined;
          let readme: string | undefined;
          let readmeFile: string | undefined;
          if (!input.file) {
            for (const candidate of rankLocalSkillReadmes(files, input.locale)) {
              const candidateText = await readLocalSkillReadme(folderReal, candidate);
              if (candidateText !== undefined) {
                readme = candidateText;
                readmeFile = candidate;
                break;
              }
            }
          }
          const stats = folderStats(skill.folder);
          const detailed = { ...withRecords(project, cachedMarketSkills())(skill), size: stats.size, scripts: stats.scripts };
          return {
            text: text ?? `${file}: ${targetSize} bytes, not text`,
            data: {
              skill: detailed,
              file,
              size: targetSize,
              ...(text !== undefined ? { text } : {}),
              ...(image ? { image } : {}),
              ...(readme !== undefined && readmeFile ? { readme, readmeFile } : {}),
              files,
            },
          };
        },
      }),
      defineEntry({
        name: "skill_add",
        command: ["skill", "add"],
        summary: "Install Skills from a folder, a zip, the Skills market or GitHub, for every project or this one",
        description: "Shows what it would install and where; installs with --yes. A source with several Skills installs them all unless --names picks. A market Skill brings the Skills it links to. One of the same name already there is replaced only with --replace.",
        risk: "write",
        scope: "global",
        positional: ["source"],
        input: addInput,
        preview: async (input, context) => {
          const place = await placeOf(input.project, context.cwd);
          const staged = await stageSource(home, input.source, context.cwd, market, GitHubAccount.for(home).publicAuth());
          try {
            const { skills, replacing } = choose(staged, input.names, home, place);
            const lines = skills.map((skill) => `${skill.name}${replacing.includes(skill.name) ? " (replaces the one there)" : ""}${skill.scripts ? " (has scripts an agent may run)" : ""}${skill.description ? `\n  ${skill.description}` : ""}`);
            return {
              text: `Install ${skills.length === 1 ? "this Skill" : `these ${skills.length} Skills`} from ${staged.source} ${where(place)} (${placeFolder(home, place)}):\n${lines.join("\n")}`,
              data: { source: staged.source, place: place.scope, folder: placeFolder(home, place), skills: skills.map(({ name, description, scripts, id }) => ({ name, description, scripts, ...(id ? { id } : {}), replaces: replacing.includes(name) })) },
            };
          } finally {
            staged.done();
          }
        },
        run: async (input, context) => {
          const place = await placeOf(input.project, context.cwd);
          const staged = await stageSource(home, input.source, context.cwd, market, GitHubAccount.for(home).publicAuth());
          try {
            const { skills } = choose(staged, input.names, home, place);
            const folders = await install(home, place, staged, skills, input.replace ?? false);
            notifyChanged(place.scope === "project" ? place.root : undefined);
            // A page's uploaded ZIP (PUT /v1/uploads) is removed once installed cleanly, keeping it available for retries on failure.
            const resolved = path.resolve(context.cwd ?? process.cwd(), expandTilde(cleanUserPath(input.source, context.cwd)));
            const uploadsDir = path.join(home, UPLOADS);
            const realResolved = await realpath(resolved).catch(() => resolved);
            const realUploads = await realpath(uploadsDir).catch(() => uploadsDir);
            if (samePath(path.dirname(realResolved), realUploads)) rmSync(realResolved, { force: true });
            return { text: `Installed ${skills.map((skill) => skill.name).join(", ")} ${where(place)}`, data: { place: place.scope, skills: skills.map((skill, at) => ({ name: skill.name, folder: folders[at] })) } };
          } finally {
            staged.done();
          }
        },
      }),
      defineEntry({
        name: "skill_update",
        command: ["skill", "update"],
        summary: "Update installed market Skills to their latest version in the Skills market",
        description: "Checks installed Skills that came from the Skills market (for every project, or with --project this project's own). Shows what will update and warns if local files were edited since install; updates with --yes.",
        risk: "write",
        scope: "global",
        positional: ["name"],
        input: Type.Object({
          name: Type.Optional(Type.String({ minLength: 1, description: "Update only this Skill; omit to update all outdated market Skills there" })),
          names: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 1000, uniqueItems: true, description: "Update only these Skills in one batch (cannot be combined with name)" })),
          project: Type.Optional(Type.Boolean({ description: "Check this project's own Skills instead of every project's" })),
          reviewId: Type.Optional(Type.String({ minLength: 1, maxLength: 64, description: "Optional review token from the preview step binding approval to the exact reviewed update set" })),
        }),
        preview: async (input, context) => {
          const { place, requested, items, unlisted, checkedCount } = await outdated(input, context.cwd);
          if (!items.length) {
            return { unchanged: noSkillUpdates(requested, place, unlisted, checkedCount) };
          }
          const reviewId = reviews.issue("update", updateFingerprint(place, items));
          const updates = items.map(({ name, record, listed, modified, fromDisplayVersion, addedDeps, blockedDeps }) => ({
            name,
            id: record.id!,
            from: record.version!,
            to: listed.release.version,
            ...(fromDisplayVersion ? { fromDisplayVersion } : {}),
            ...(listed.displayVersion ? { toDisplayVersion: listed.displayVersion } : {}),
            ...(listed.updatedAt ? { updatedAt: listed.updatedAt } : {}),
            ...(addedDeps.length ? { addedDependencies: addedDeps.map((dep) => dep.name) } : {}),
            ...(blockedDeps.length ? { blockedDependencies: blockedDeps } : {}),
            modified,
          }));
          const lines = updates.map((each) => {
            const ver = each.fromDisplayVersion && each.toDisplayVersion && each.fromDisplayVersion !== each.toDisplayVersion ? `${each.fromDisplayVersion} → ${each.toDisplayVersion}` : `${each.from} → ${each.to}`;
            const deps = each.addedDependencies?.length ? ` (+ ${each.addedDependencies.join(", ")})` : "";
            const blocked = each.blockedDependencies?.length ? ` (linked Skill ${each.blockedDependencies.join(", ")} already exists locally and will not be overwritten)` : "";
            const mod = each.modified ? " (edited locally; updating will overwrite local changes)" : "";
            return `${each.name} (${each.id}): ${ver}${deps}${blocked}${mod}`;
          });
          const unlistedNote = unlisted.length ? `\nNote: ${formatUnlisted(unlisted)}` : "";
          return {
            text: `Update ${updates.length === 1 ? "this Skill" : `these ${updates.length} Skills`} ${where(place)}:\n${lines.join("\n")}${unlistedNote}`,
            data: { reviewId, place: place.scope, updates, ...(unlisted.length ? { unlisted } : {}) },
          };
        },
        run: async (input, context) => {
          const { place, requested, items, unlisted, checkedCount } = await outdated(input, context.cwd);
          const reviewId = context.approvedReviewId ?? input.reviewId;
          if (reviewId) {
            const mismatch = reviews.verify(reviewId, "update", updateFingerprint(place, items));
            if (mismatch) throw new EngineError("conflict", mismatch);
          }
          if (!items.length) {
            return noSkillUpdates(requested, place, unlisted, checkedCount);
          }
          const updated: { name: string; id: string; from: string; to: string; addedDependencies?: string[] }[] = [];
          try {
            for (const { name, folder, record, listed, localSha256, addedDeps } of items) {
              const staged = await stageMarketSkills(home, [listed, ...addedDeps], listed.id);
              try {
                // Revalidate after download and pass exact expectations into `install()` so the synchronous swap rejects concurrent local edits or colliding new dependencies.
                const current = recordOf(home, place, name);
                if (!current || current.id !== record.id || current.version !== record.version || !existsSync(path.join(folder, "SKILL.md"))) {
                  if (reviewId) throw new EngineError("conflict", `${name} changed locally after preview; review the update again before confirming.`);
                  continue;
                }
                if (!localSha256) {
                  throw new EngineError("conflict", `${name} could not be hashed for safe update verification; check its file permissions and review the update again.`);
                }
                const expectations: Record<string, InstallExpectation> = {
                  [listed.name]: { sha256: localSha256 },
                  ...Object.fromEntries(addedDeps.map((dep) => [dep.name, { absent: true as const }])),
                };
                await install(home, place, staged, staged.skills, true, expectations);
                updated.push({
                  name: listed.name,
                  id: listed.id,
                  from: record.version!,
                  to: listed.release.version,
                  ...(addedDeps.length ? { addedDependencies: addedDeps.map((dep) => dep.name) } : {}),
                });
              } finally {
                staged.done();
              }
            }
          } finally {
            if (updated.length) notifyChanged(place.scope === "project" ? place.root : undefined);
          }
          if (!updated.length) return noSkillUpdates(requested, place, unlisted, checkedCount);
          const unlistedNote = unlisted.length ? `\nNote: ${formatUnlisted(unlisted)}` : "";
          return {
            text:
              updated
                .map((each) => `Updated ${each.name} (${each.from} → ${each.to})${each.addedDependencies?.length ? ` + ${each.addedDependencies.join(", ")}` : ""}`)
                .join("\n") + unlistedNote,
            data: { updated, ...(unlisted.length ? { unlisted } : {}) },
          };
        },
      }),
      defineEntry({
        name: "skill_open",
        command: ["skill", "open"],
        agents: false,
        localOnly: true,
        summary: "Open an installed Skill's folder in the system file manager",
        risk: "read",
        scope: "global",
        positional: ["name"],
        input: Type.Object({
          name: Type.String({ minLength: 1 }),
          scope: Type.Optional(Type.Union([Type.Literal("builtin"), Type.Literal("plugin"), Type.Literal("global"), Type.Literal("project")], { description: "Where it comes from, when there are several of the name" })),
          plugin: Type.Optional(Type.String({ minLength: 1, description: "Plugin name, when opening a plugin's Skill" })),
        }),
        run: async (input, context) => {
          const project = context.cwd ? await findProject(context.cwd) : undefined;
          const named = listSkills(home, project, plugins.snapshot()).filter((skill) => skill.name === input.name && (!input.scope || skill.scope === input.scope) && (!input.plugin || skill.plugin === input.plugin));
          const skill = named.find((each) => each.on) ?? named[0];
          if (!skill) throw new EngineError("not_found", `No Skill ${input.name}${input.scope ? ` (${input.scope})` : ""} here`, { next: "omg skill list" });
          await openFolder(skill.folder);
          return { text: `Opened ${skill.name}'s folder (${skill.folder}).`, data: { name: skill.name, folder: skill.folder } };
        },
      }),
      defineEntry({
        name: "skill_enable",
        command: ["skill", "enable"],
        agents: false,
        summary: "Enable or disable a shared Skill in this project's ohmygame.json, or (with --global) for every project",
        risk: "write",
        scope: "global",
        positional: ["name"],
        input: Type.Object({
          name: Type.String({ minLength: 1 }),
          enabled: Type.Boolean({ default: true, description: "Use --no-enabled to turn the Skill off" }),
          global: Type.Optional(Type.Boolean({ description: "Turn a global Skill on or off for every project (in skills.json)" })),
        }),
        run: async (input, context) => {
          if (input.global) {
            const global = listSkills(home, undefined, plugins.snapshot()).find((skill) => skill.scope === "global" && skill.name === input.name);
            if (!global) throw new EngineError("not_found", `No global Skill ${input.name}`, { next: "omg skill list" });
            setGlobalEnabled(home, input.name, input.enabled);
            notifyChanged();
            return {
              text: input.enabled ? `Enabled ${input.name} for every project.` : `Disabled ${input.name} for every project.`,
              data: { name: input.name, enabled: input.enabled, global: true },
            };
          }
          const root = context.cwd ? await findProject(context.cwd) : undefined;
          if (!root) throw new EngineError("not_found", "Not inside a project.", { next: "cd into a project folder, or add --global for every project" });
          const skills = listSkills(home, root, plugins.snapshot());
          const own = skills.find((skill) => skill.name === input.name && skill.scope === "project");
          const shared =
            skills.find((skill) => skill.name === input.name && skill.scope !== "project" && skill.off !== "shadowed") ??
            skills.find((skill) => skill.name === input.name && skill.scope !== "project");
          if (!input.enabled && own && !shared) {
            throw new EngineError("invalid_input", `${input.name} is this project's own Skill; remove or move it instead of turning it off in ohmygame.json`, { next: `omg skill remove ${input.name} --project` });
          }
          if (!shared) {
            throw new EngineError("not_found", `No shared Skill ${input.name} to ${input.enabled ? "enable" : "turn off"} here`, { next: "omg skill list" });
          }
          if (shared.scope === "global" && shared.off === "disabled") {
            throw new EngineError("invalid_input", `${input.name} is disabled for every project`, { next: `omg skill enable ${input.name} --global` });
          }
          const activePlugins = activeProjectPlugins(home, root);
          const optInShared =
            (shared.scope === "plugin" && Boolean(shared.plugin) && !activePlugins.has(shared.plugin!)) ||
            (shared.scope === "global" && shared.mode === "on-demand");
          await changeSettings(root, (settings) => {
            const current = settings.skills && typeof settings.skills === "object" && !Array.isArray(settings.skills) ? { ...(settings.skills as Record<string, unknown>) } : {};
            if (input.enabled) {
              if (optInShared) current[input.name] = true;
              else delete current[input.name];
            } else {
              if (optInShared) delete current[input.name];
              else current[input.name] = false;
            }
            if (Object.keys(current).length) settings.skills = current;
            else delete settings.skills;
          });
          notifyChanged(root);
          return {
            text: input.enabled ? `Enabled ${input.name} in ${path.basename(root)}.` : `Disabled ${input.name} in ${path.basename(root)}.`,
            data: { name: input.name, enabled: input.enabled, root },
          };
        },
      }),
      defineEntry({
        name: "skill_remove",
        command: ["skill", "remove"],
        summary: "Remove an installed Skill, for every project or (with --project) this project's own",
        risk: "write",
        scope: "global",
        positional: ["name"],
        input: Type.Object({ name: Type.String({ minLength: 1 }), project: Type.Optional(Type.Boolean({ description: "This project's own, in .agents/skills" })) }),
        preview: async (input, context) => {
          const place = await placeOf(input.project, context.cwd);
          return { text: `Remove the Skill ${input.name} ${where(place)} (${path.join(placeFolder(home, place), input.name)})`, data: { name: input.name, place: place.scope } };
        },
        run: async (input, context) => {
          const place = await placeOf(input.project, context.cwd);
          if (place.scope === "global") unwatchDev(input.name);
          const folder = remove(home, place, input.name);
          notifyChanged(place.scope === "project" ? place.root : undefined);
          return { text: `Removed ${input.name} ${where(place)}`, data: { name: input.name, folder } };
        },
      }),
      defineEntry({
        name: "skill_mode",
        command: ["skill", "mode"],
        agents: false,
        summary: "Set whether a global Skill is always active in every project or on-demand (0 tokens until enabled or @-mentioned)",
        risk: "write",
        scope: "global",
        positional: ["name", "mode"],
        input: Type.Object({
          name: Type.String({ minLength: 1 }),
          mode: Type.Union([Type.Literal("always"), Type.Literal("on-demand")], { description: "always: active in every project; on-demand: 0 tokens until enabled in a project or @-mentioned" }),
        }),
        run: async (input) => {
          const found = listSkills(home, undefined, plugins.snapshot()).find((skill) => skill.scope === "global" && skill.name === input.name);
          if (!found) throw new EngineError("not_found", `No global Skill ${input.name}`, { next: "omg skill list" });
          setGlobalMode(home, input.name, input.mode);
          notifyChanged();
          return {
            text: input.mode === "on-demand" ? `${input.name} is now on-demand (enable per project or @-mention it in chat).` : `${input.name} is now active in every project.`,
            data: { name: input.name, mode: input.mode },
          };
        },
      }),
      defineEntry({
        name: "skill_new",
        command: ["skill", "new"],
        localOnly: true,
        summary: "Scaffold a starter Agent Skill folder with SKILL.md",
        risk: "write",
        scope: "global",
        positional: ["folder"],
        input: Type.Object({
          folder: Type.String({ minLength: 1, description: "Folder to create (its basename is the Skill name unless --name is passed)" }),
          name: Type.Optional(Type.String({ minLength: 1, description: "Skill name (lowercase letters, digits, hyphens; defaults to folder basename)" })),
          description: Type.Optional(Type.String({ maxLength: 1024, description: "Short description (recommended under 300 characters)" })),
        }),
        run: async (input, context) => {
          const target = path.resolve(context.cwd ?? process.cwd(), expandTilde(input.folder));
          const name = input.name?.trim() || path.basename(target);
          if (!SKILL_NAME.test(name) || name.length > SKILL_NAME_MAX || name === "ohmygame") {
            throw new EngineError("invalid_input", `"${name}" can't be a Skill's name: use lowercase letters, digits, and hyphens (max ${SKILL_NAME_MAX} chars).`);
          }
          const problem = nameProblem(path.basename(target));
          if (problem) throw new EngineError("invalid_input", `${path.basename(target)} can't be a folder name; ${problem}.`);
          if (existsSync(path.join(target, "SKILL.md"))) throw new EngineError("conflict", `${target} already has a SKILL.md.`);
          const files = scaffoldSkillFiles(name, input.description ? { description: input.description } : {});
          await mkdir(target, { recursive: true });
          for (const [file, text] of Object.entries(files)) {
            await writeFile(path.join(target, file), text, "utf8");
          }
          const real = await realpath(target);
          return {
            text: `Created Skill ${name} in ${real}.\nNext: omg skill check ${input.folder}`,
            data: { name, folder: real, files: Object.keys(files) },
            files: Object.keys(files).map((file) => path.join(real, file)),
          };
        },
      }),
      defineEntry({
        name: "skill_check",
        command: ["skill", "check"],
        summary: "Validate a Skill folder or collection: frontmatter, token cost, relative links, size, and safety",
        risk: "read",
        scope: "global",
        positional: ["folder"],
        input: Type.Object({
          folder: Type.String({ minLength: 1, description: "A Skill folder (with SKILL.md) or folder of Skills (for example skills/)" }),
        }),
        run: async (input, context) => {
          const { result } = await checkedSkillTarget(input.folder, context.cwd);
          const summaryLines = result.skills.map(
            (skill) =>
              `${skill.errors.length ? "✗" : "✓"} ${skill.name}  ${skill.descriptionChars} chars (~${skill.estimatedTokens} tokens/turn, body ~${skill.bodyTokens} tokens, ${skill.files} file${skill.files === 1 ? "" : "s"}${skill.scripts ? ", has scripts" : ""})`,
          );
          const lines = [
            ...summaryLines,
            ...(result.errors.length ? ["", "Errors:", ...result.errors.map((err) => `  - ${err}`)] : []),
            ...(result.warnings.length ? ["", "Warnings:", ...result.warnings.map((warn) => `  - ${warn}`)] : []),
          ];
          if (!result.ok) throw new EngineError("invalid_input", lines.join("\n"));
          return { text: lines.join("\n"), data: result };
        },
      }),
      defineEntry({
        name: "skill_dev",
        command: ["skill", "dev"],
        localOnly: true,
        summary: "Link a local Skill folder (or collection folder) into OhMyGame with hot reload on edit",
        description: "Links each Skill in the folder directly into `<home>/skills/` without copying and watches for file changes. `omg skill remove <name>` unlinks it without deleting your source files.",
        risk: "write",
        scope: "global",
        positional: ["folder"],
        input: Type.Object({
          folder: Type.String({ minLength: 1, description: "A Skill folder (containing SKILL.md) or a folder containing Skill subfolders (such as skills/)" }),
          replace: Type.Optional(Type.Boolean({ description: "Replace an existing global Skill of the same name" })),
          mode: Type.Optional(Type.Union([Type.Literal("always"), Type.Literal("on-demand")], { description: "always (default) or on-demand" })),
        }),
        preview: async (input, context) => {
          const { target, result: checked } = await checkedSkillTarget(input.folder, context.cwd);
          if (!checked.ok) throw new EngineError("invalid_input", checked.errors.join("\n"));
          const globals = globalSkills(home);
          const items = checked.skills.map((skill) => ({
            name: skill.name,
            folder: skill.folder,
            description: skill.description,
            replaces: Boolean(lstatSync(path.join(globals, skill.name), { throwIfNoEntry: false })),
          }));
          return {
            text: `Link ${items.map((item) => `${item.name}${item.replaces ? " (replaces existing)" : ""}`).join(", ")} in dev mode (edits reload live).`,
            data: { folder: target, skills: items },
          };
        },
        run: async (input, context) => {
          const { result: checked } = await checkedSkillTarget(input.folder, context.cwd);
          if (!checked.ok) throw new EngineError("invalid_input", checked.errors.join("\n"));
          const linked: { name: string; folder: string; source: string }[] = [];
          for (const skill of checked.skills) {
            const link = devLinkSkill(home, skill.folder, skill.name, input.replace ?? false, input.mode);
            watchDev(skill.name, skill.folder);
            linked.push({ name: skill.name, folder: link, source: skill.folder });
          }
          notifyChanged();
          return {
            text: `Linked ${linked.map((each) => each.name).join(", ")} in dev mode. Edits reload automatically; omg skill remove <name> unlinks without deleting your files.`,
            data: { skills: linked },
          };
        },
      }),
      defineEntry({
        name: "skill_fork",
        command: ["skill", "fork"],
        localOnly: true,
        summary: "Copy an installed, project, plugin, or built-in Skill into a local folder to customize it",
        risk: "write",
        scope: "global",
        positional: ["name", "folder"],
        input: Type.Object({
          name: Type.String({ minLength: 1, description: "Skill name to copy" }),
          folder: Type.Optional(Type.String({ minLength: 1, description: "Destination folder (defaults to ./<name>)" })),
          scope: Type.Optional(Type.Union([Type.Literal("builtin"), Type.Literal("plugin"), Type.Literal("global"), Type.Literal("project")])),
          plugin: Type.Optional(Type.String({ minLength: 1 })),
          newName: Type.Optional(Type.String({ minLength: 1, description: "Optional new Skill name in SKILL.md frontmatter" })),
        }),
        run: async (input, context) => {
          const project = context.cwd ? await findProject(context.cwd) : undefined;
          const named = listSkills(home, project, plugins.snapshot()).filter((skill) => skill.name === input.name && (!input.scope || skill.scope === input.scope) && (!input.plugin || skill.plugin === input.plugin));
          const skill = named.find((each) => each.on) ?? named[0];
          if (!skill) throw new EngineError("not_found", `No Skill ${input.name}${input.scope ? ` (${input.scope})` : ""} here`, { next: "omg skill list" });
          const finalName = input.newName?.trim() || skill.name;
          if (!SKILL_NAME.test(finalName) || finalName.length > SKILL_NAME_MAX || finalName === "ohmygame") {
            throw new EngineError("invalid_input", `"${finalName}" can't be a Skill's name.`);
          }
          const dest = path.resolve(context.cwd ?? process.cwd(), expandTilde(input.folder ?? finalName));
          if (existsSync(dest) && readdirSafe(dest).length > 0) throw new EngineError("conflict", `${dest} already exists and is not empty.`);
          await copySkillClean(skill.folder, dest, finalName);
          const realDest = await realpath(dest);
          return {
            text: `Forked ${skill.name} to ${realDest}.\nNext: omg skill dev ${input.folder ?? finalName} --yes`,
            data: { name: finalName, from: skill.name, folder: realDest },
          };
        },
      }),
      defineEntry({
        name: "skill_studio",
        command: ["skill", "studio"],
        localOnly: true,
        summary: "Open, promote, or fork an existing Skill into a standalone OhMyGame Skill Studio workspace",
        description:
          "Transfers or copies an existing Skill (from a game project's .agents/skills or .claude/skills, global skills, a plugin, or built-in) into a dedicated Skill Studio under `<home>/skill-projects/` so you can iterate with AI, experiment in a clean sandbox, hot-link globally, and publish. With `--action move`, moves a project or global own Skill and links it globally via `skill dev` so existing projects keep working; with `--action copy`, keeps the original untouched.",
        risk: "write",
        scope: "global",
        positional: ["name"],
        input: Type.Object({
          name: Type.String({ minLength: 1, description: "Skill name to open in a Skill Studio" }),
          scope: Type.Optional(Type.Union([Type.Literal("builtin"), Type.Literal("plugin"), Type.Literal("global"), Type.Literal("project")])),
          plugin: Type.Optional(Type.String({ minLength: 1 })),
          action: Type.Optional(Type.Union([Type.Literal("move"), Type.Literal("copy")], { description: "move: migrate into Skill Studio and dev-link globally; copy: fork into Skill Studio while keeping the original" })),
          newName: Type.Optional(Type.String({ minLength: 1, description: "Optional new Skill name when copying/forking" })),
        }),
        run: async (input, context) => {
          const project = context.cwd ? await findProject(context.cwd) : undefined;
          const named = listSkills(home, project, plugins.snapshot()).filter((skill) => skill.name === input.name && (!input.scope || skill.scope === input.scope) && (!input.plugin || skill.plugin === input.plugin));
          const skill = named.find((each) => each.on) ?? named[0];
          if (!skill) throw new EngineError("not_found", `No Skill ${input.name}${input.scope ? ` (${input.scope})` : ""} here`, { next: "omg skill list" });
          const registry = ProjectRegistry.for(home);
          const record =
            skill.scope === "global"
              ? recordOf(home, { scope: "global" }, skill.name)
              : skill.scope === "project" && project
                ? recordOf(home, { scope: "project", root: project }, skill.name)
                : undefined;
          const isClaudeOnly = skill.scope === "project" && skill.agents.length === 1 && skill.agents[0] === "claude";
          const isMarketOrGitHub = Boolean(record?.source?.startsWith("market:") || record?.source?.startsWith("github:"));
          const canMove = (skill.scope === "project" && !isClaudeOnly && !isMarketOrGitHub) || (skill.scope === "global" && !isMarketOrGitHub);
          const action = input.action ?? (canMove && !input.newName ? "move" : "copy");
          if (action === "move" && !canMove) {
            throw new EngineError("invalid_input", `${skill.name} can only be copied/forked into a Skill Studio (use --action copy).`);
          }
          // If already dev-linked from an existing Skill Studio and moving/opening without renaming, jump straight to it.
          if (action === "move" && record?.dev && !input.newName) {
            const allProjects = await registry.list({ visuals: false });
            const existing = allProjects.find((each) => !each.missing && each.kind === "skill" && isWithinPath(each.root, record.source));
            if (existing) {
              return {
                text: `${skill.name} is already in Skill Studio ${existing.name} (${existing.root}).`,
                data: { root: existing.root, projectName: existing.name, name: skill.name, linked: true, existing: true },
              };
            }
          }
          const finalName = input.newName?.trim() || (skill.name === "ohmygame" ? "ohmygame-custom" : skill.name);
          if (!SKILL_NAME.test(finalName) || finalName.length > SKILL_NAME_MAX || finalName === "ohmygame") {
            throw new EngineError("invalid_input", `"${finalName}" can't be a Skill's name.`);
          }
          const studioRoot = await claimSkillStudioFolder(home, finalName);
          let studioRegistered = false;
          try {
            await initSkillStudioBase(studioRoot);
            const targetSkillDir = path.join(studioRoot, "skills", finalName);
            await copySkillClean(skill.folder, targetSkillDir, finalName);
            await registry.record(studioRoot, { force: true });
            studioRegistered = true;
            let linked = false;
            if (action === "move") {
              const previousMode = record?.mode;
              const wasDisabled = skill.scope === "global" && Boolean(loadRecords(home).value.disabled?.includes(skill.name));
              if (skill.scope === "global") unwatchDev(skill.name);
              try {
                devLinkSkill(home, targetSkillDir, finalName, true, previousMode, { preserveDisabled: wasDisabled && finalName === skill.name });
                if (wasDisabled && finalName !== skill.name) setGlobalEnabled(home, finalName, false);
              } catch (linkCause) {
                if (skill.scope === "global" && record?.dev && existsSync(record.source)) watchDev(skill.name, record.source);
                throw linkCause;
              }
              if (skill.scope === "project" && project) {
                remove(home, { scope: "project", root: project }, skill.name);
              } else if (skill.scope === "global" && finalName !== skill.name) {
                remove(home, { scope: "global" }, skill.name);
              }
              watchDev(finalName, targetSkillDir);
              linked = true;
              notifyChanged(skill.scope === "project" ? project : undefined);
            }
            const projectName = path.basename(studioRoot);
            return {
              text:
                action === "move"
                  ? `Moved ${skill.name} into Skill Studio ${projectName} (${studioRoot}) and linked it globally.`
                  : `Copied ${skill.name} into Skill Studio ${projectName} (${studioRoot}).`,
              data: { root: studioRoot, projectName, name: finalName, action, linked },
            };
          } catch (cause) {
            if (studioRegistered) await registry.forget(studioRoot).catch(() => {});
            await rm(studioRoot, { recursive: true, force: true }).catch(() => {});
            throw cause;
          }
        },
      }),
      defineEntry({
        name: "project_skill",
        command: ["project", "skill"],
        summary: "Inspect the Skills in a Skill Studio project: validation, token budgets, dev-link state, and lab test cases",
        risk: "read",
        scope: "project",
        input: Type.Object({}),
        run: async (_input, context) => {
          const root = await projectRoot(context.cwd!);
          const settings = await readProjectSettings(root);
          const found = await chosenSkill(root, settings);
          if (!found) return { text: 'This project is not a Skill Studio: ohmygame.json names no "skill" folder.', data: { studio: null } };
          // Keep the built-in authoring meta-skill and its references fresh when the engine updates.
          await syncSkillAuthoringSkill(root);
          const relative = relativePath(root, found);
          const checked = checkSkillFolder(found);
          const globals = recordsAt(home, { scope: "global" });
          const globalRoot = globalSkills(home);
          const skills = await Promise.all(
            checked.skills.map(async (skill) => {
              const realSkill = realpathSync(skill.folder);
              const rec = globals[skill.name];
              const linkExists = Boolean(lstatSync(path.join(globalRoot, skill.name), { throwIfNoEntry: false })?.isSymbolicLink());
              const linked = Boolean(rec?.dev && rec.source && samePath(rec.source, realSkill) && linkExists);
              const installedFrom = !linked && existsSync(path.join(globalRoot, skill.name, "SKILL.md")) ? (rec?.source ?? "global") : undefined;
              const skillRel = relativePath(root, skill.folder);
              const filesList = filesOf(skill.folder);
              const readableReadmes = await readableReadmesOf(realSkill, filesList);
              return {
                ...skill,
                relative: skillRel,
                ...(skill.cover ? { cover: `${skillRel}/${skill.cover}` } : {}),
                linked,
                mode: linked && rec?.mode === "on-demand" ? ("on-demand" as const) : ("always" as const),
                ...(installedFrom ? { installedFrom } : {}),
                filesList,
                readableReadmes,
              };
            }),
          );
          const rawCollection = settings.collection && typeof settings.collection === "object" && !Array.isArray(settings.collection) ? (settings.collection as Record<string, unknown>) : undefined;
          const collectionSkills = Array.isArray(rawCollection?.skills) ? rawCollection.skills.filter((each): each is string => typeof each === "string" && each.trim().length > 0) : undefined;
          const collection = rawCollection
            ? {
                ...(typeof rawCollection.repository === "string" ? { repository: rawCollection.repository } : {}),
                ...(typeof rawCollection.title === "string" ? { title: rawCollection.title } : {}),
                ...(typeof rawCollection.description === "string" ? { description: rawCollection.description } : {}),
                ...(collectionSkills?.length ? { skills: collectionSkills } : {}),
              }
            : undefined;
          const labCases = readLabCases(root);
          const sandboxDir = path.join(root, "sandbox");
          const sandboxEntries = existsSync(sandboxDir) ? readdirSafe(sandboxDir).filter((name) => !name.startsWith(".") && name !== PROJECT_FILE) : [];
          const sandboxHasGame = existsSync(path.join(sandboxDir, "index.html"));
          const studio = {
            folder: found,
            relative,
            ok: checked.ok,
            errors: checked.errors,
            warnings: checked.warnings,
            skills,
            ...(collection && Object.keys(collection).length ? { collection } : {}),
            labCases,
            sandbox: { files: sandboxEntries.length, hasGame: sandboxHasGame },
          };
          const text = skills.length
            ? skills.map((skill) => `${skill.name} (${skill.linked ? `linked · ${skill.mode}` : "draft"}, ~${skill.estimatedTokens} tokens/turn)`).join("\n")
            : `No Skills in ${relative}/ yet.`;
          return { text, data: { studio } };
        },
      }),
      defineEntry({
        name: "skill_lab",
        command: ["skill", "lab"],
        agents: false,
        summary: "Manage saved experiment test cases and reset the clean-room sandbox of a Skill Studio",
        risk: "write",
        scope: "project",
        input: Type.Object({
          action: Type.Union([Type.Literal("list"), Type.Literal("save"), Type.Literal("reset")], { default: "list", description: "list test cases, save updated test cases, or reset sandbox/" }),
          cases: Type.Optional(
            Type.Array(
              Type.Object({
                id: Type.String({ minLength: 1, maxLength: 64 }),
                prompt: Type.String({ minLength: 1, maxLength: 4000 }),
                mode: Type.Union([Type.Literal("natural"), Type.Literal("direct")]),
                skill: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
                note: Type.Optional(Type.String({ maxLength: 500 })),
              }),
              { maxItems: 50 },
            ),
          ),
        }),
        run: async (input, context) => {
          const root = await projectRoot(context.cwd!);
          if (!(await chosenSkill(root))) {
            throw new EngineError("invalid_input", "skill lab only runs inside a Skill Studio project.");
          }
          if (input.action === "save") {
            const next = input.cases ?? [];
            writeLabCases(root, next);
            return { text: `Saved ${next.length} test case${next.length === 1 ? "" : "s"}.`, data: { cases: next } };
          }
          if (input.action === "reset") {
            const sandboxDir = path.join(root, "sandbox");
            await rm(sandboxDir, { recursive: true, force: true });
            await mkdir(sandboxDir, { recursive: true });
            await writeFile(path.join(sandboxDir, PROJECT_FILE), projectFileText({ sandbox: true }));
            emit("project.changed", { project: root, files: ["sandbox"] });
            return { text: "Reset sandbox/.", data: { reset: true } };
          }
          const cases = readLabCases(root);
          return {
            text: cases.length ? cases.map((each) => `[${each.mode}] ${each.prompt}`).join("\n") : "No saved test cases.",
            data: { cases },
          };
        },
      }),
    );
    return {
      stop: async () => {
        for (const stopWatch of watchers.values()) stopWatch();
        watchers.clear();
      },
    };
  };
}
