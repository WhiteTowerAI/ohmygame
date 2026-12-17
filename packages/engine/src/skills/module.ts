// The Skills entries (`omg skill …`), the only way the web UI reaches Skills. See library.ts.
import { expandTilde, isWithinPath } from "../core/relative.ts";
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import { defineEntry } from "../core/entry.ts";
import type { EngineModule } from "../core/module.ts";
import { openFolder } from "../core/process.ts";
import { UPLOADS } from "../core/server.ts";
import { changeSettings, findProject } from "../project/paths.ts";
import { ProjectRegistry } from "../project/registry.ts";
import { EngineError } from "../core/errors.ts";
import { GitHubAccount } from "../github/account.ts";
import { choose, folderStats, install, installedIds, isSkillModified, move, type Place, placeFolder, recordOf, recordsAt, remove, setGlobalEnabled, stageMarketSkill, stageSource } from "./install.ts";
import { activeProjectPlugins, listSkills, readSkill as readSkillFile, type Skill } from "./library.ts";
import { cachedMarket, type MarketIndex, marketUrl, readMarket } from "./market.ts";
import { type Collection, COVER_MAX_BYTES, prepare, publish, type PublishCover, type PublishOptions, REPOSITORY_NAME, slug } from "./publish.ts";

/** The largest text file `skill_show` returns inline. */
const MAX_SHOWN = 512 * 1024;
/** The largest image file `skill_show` returns as a data URL preview. */
const MAX_IMAGE_SHOWN = 5 * 1024 * 1024;

/** A Skill's files, relative to its folder, without hidden ones; at most `max`. */
function filesOf(folder: string, max = 200): string[] {
  const found: string[] = [];
  const walk = (relative: string) => {
    let names: string[];
    try {
      names = readdirSync(path.join(folder, relative), { withFileTypes: true }).filter((each) => !each.name.startsWith(".")).map((each) => (each.isDirectory() ? `${each.name}/` : each.name)).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (found.length >= max) return;
      if (name.endsWith("/")) walk(path.join(relative, name));
      else found.push(path.join(relative, name).split(path.sep).join("/"));
    }
  };
  walk("");
  return found;
}

/** A folder's names, or none when it isn't there. */
const readdirSafe = (folder: string) => {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
};

/** Where each chat's agent gets its Skills copied: one folder per chat, made again each time its agent starts. */
export const stagingFolder = (home: string, chat: string) => path.join(home, "chat-skills", chat);

/** A picture's MIME subtype from its magic bytes (PNG, JPEG, WebP, or GIF). */
const imageMime = (bytes: Buffer): string | undefined =>
  bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    ? "image/png"
    : bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
      ? "image/jpeg"
      : bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP"
        ? "image/webp"
        : bytes.subarray(0, 6).toString("latin1") === "GIF87a" || bytes.subarray(0, 6).toString("latin1") === "GIF89a"
          ? "image/gif"
          : undefined;

/** A cover's kind, from its first bytes. */
const pictureType = (bytes: Buffer) => {
  const mime = imageMime(bytes);
  return mime === "image/png" ? "png" : mime === "image/jpeg" ? "jpg" : mime === "image/webp" ? "webp" : undefined;
};

const SCOPE_WORDS: Record<Skill["scope"], string> = { builtin: "comes with OhMyGame", plugin: "comes with a plugin", global: "every project", project: "this project" };

export function skillsModule(): EngineModule {
  return ({ home, catalog, config, publish: emit }) => {
    const notifyChanged = (project?: string) => emit("skills.changed", project ? { project } : {});
    /** Every project's Skills, or with `project`, the project's own; a project needs a folder inside one. */
    const placeOf = async (project: boolean | undefined, cwd: string | undefined): Promise<Place> => {
      if (!project) return { scope: "global" };
      const root = cwd ? await findProject(cwd) : undefined;
      if (!root) throw new EngineError("invalid_input", "--project needs a folder inside a project", { next: "omg skill add <source> (for every project)" });
      return { scope: "project", root };
    };
    /** A Skill with where it was installed from, install timestamp, and any newer market version in the cached index. */
    const withRecords = (root: string | undefined, marketVersions?: Map<string, string>) => (skill: Skill) => {
      const record = skill.scope === "global" ? recordOf(home, { scope: "global" }, skill.name) : skill.scope === "project" && root ? recordOf(home, { scope: "project", root }, skill.name) : undefined;
      const latest = record?.id && record.version ? marketVersions?.get(record.id) : undefined;
      const update = latest && latest !== record!.version ? latest : undefined;
      return record
        ? {
            ...skill,
            source: record.source,
            ...(record.at ? { installedAt: record.at } : {}),
            ...(record.id ? { id: record.id, version: record.version } : {}),
            ...(update ? { update } : {}),
          }
        : skill;
    };
    const cachedVersions = (): Map<string, string> => {
      const cached = cachedMarket(home, marketUrl(config.get("skills.url").value));
      return new Map((cached?.skills ?? []).map((each) => [each.id, each.release.version]));
    };
    const where = (place: Place) => (place.scope === "global" ? "for every project" : `in ${path.basename(place.root)}`);
    /** The market's index, when it is on and can be read; for telling a market id from a GitHub repository. */
    const market = async () => {
      const url = marketUrl(config.get("skills.url").value);
      return url ? (await readMarket(home, url).catch(() => undefined))?.index : undefined;
    };
    /** The Skills `skill_publish` names, checked to be the person's own, and the collection and publish options they go with. */
    const publishing = async (
      input: { names: string[]; project?: boolean; repository?: string; title?: string; description?: string; cover?: string; categories?: string[] },
      cwd: string | undefined,
    ): Promise<{ skills: { name: string; folder: string }[]; collection: Collection | undefined; options: PublishOptions; others: string[] }> => {
      const place = await placeOf(input.project, cwd);
      const folder = placeFolder(home, place);
      const skills = input.names.map((name) => {
        if (!readdirSafe(folder).includes(name) || !readSkillFile(path.join(folder, name)))
          throw new EngineError("not_found", `No Skill ${name} ${where(place)}`, { next: input.project ? "omg skill list" : "omg skill list (--project for this project's own)" });
        const source = recordOf(home, place, name)?.source;
        if (source?.startsWith("market:") || source?.startsWith("github:"))
          throw new EngineError("invalid_input", `${name} came from ${source.startsWith("market:") ? "the Skills market" : "someone's GitHub repository"}; only your own Skills can be published`);
        return { name, folder: path.join(folder, name) };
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
        if (!type || bytes.length > COVER_MAX_BYTES) throw new EngineError("invalid_input", "A cover is a PNG, JPEG or WebP picture of up to 5 MB");
        cover = { bytes, extension: type };
      }
      const options: PublishOptions = {
        ...(cover ? { cover } : {}),
        ...(input.categories?.length ? { categories: input.categories } : {}),
      };
      if (skills.length === 1) return { skills, collection: undefined, options, others: readdirSafe(folder) };
      if (!input.repository || !REPOSITORY_NAME.test(input.repository)) throw new EngineError("invalid_input", "Name the repository the collection goes in (--repository; letters, digits, '.', '-' and '_')");
      return {
        skills,
        collection: { repository: input.repository, title: input.title ?? "", description: input.description ?? "" },
        options,
        others: readdirSafe(folder),
      };
    };
    /** Finds market-installed Skills in `place` that have a newer version in the market index. */
    const outdated = async (input: { name?: string; project?: boolean }, cwd: string | undefined) => {
      const place = await placeOf(input.project, cwd);
      const url = marketUrl(config.get("skills.url").value);
      if (!url) throw new EngineError("unavailable", "The Skills market is turned off (skills.url is off).");
      const byId = new Map((await readMarket(home, url)).index.skills.map((skill) => [skill.id, skill]));
      const all = recordsAt(home, place);
      if (input.name && !all[input.name]?.id) throw new EngineError("not_found", `No market Skill ${input.name} ${where(place)}`, { next: "omg skill list" });
      const names = input.name ? [input.name] : Object.keys(all).sort();
      const items = names.flatMap((name) => {
        const record = all[name];
        const folder = path.join(placeFolder(home, place), name);
        if (!record?.id || !record.version || !existsSync(path.join(folder, "SKILL.md"))) return [];
        const listed = byId.get(record.id);
        if (!listed || listed.release.version === record.version) return [];
        return [{ name, folder, record, listed }];
      });
      return { place, items };
    };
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
          const versions = cachedVersions();
          const skills = listSkills(home, project).map(withRecords(project, versions));
          // The Skills page: every known project's own, beside the ones for all of them.
          const projects = input.everywhere
            ? (await ProjectRegistry.for(home).list()).flatMap(({ name, title, root, missing }) => {
                if (missing) return [];
                const own = listSkills(home, root).filter((skill) => skill.scope === "project").map(withRecords(root, versions));
                return own.length ? [{ name, ...(title ? { title } : {}), root, skills: own }] : [];
              })
            : undefined;
          const text = skills.length
            ? skills
                .map((skill) => {
                  const where = (skill.plugin ? `comes with the plugin ${skill.plugin}` : SCOPE_WORDS[skill.scope]) + (skill.agents.length === 1 && skill.agents[0] === "claude" ? ", Claude Code only" : "");
                  const off =
                    skill.off === "disabled"
                      ? " (disabled)"
                      : skill.off === "turned-off"
                        ? " (off here)"
                        : skill.off === "unstarred"
                          ? " (plugin not starred here)"
                          : skill.off === "shadowed"
                            ? " (this project's own of the name instead)"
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
        summary: "Move a Skill between this project's own and the ones for every project",
        description: "--to global makes this project's Skill (in .agents/skills) one for every project; --to project makes one for every project only this project's. One of the name there already is replaced only with --replace.",
        risk: "write",
        scope: "project",
        positional: ["name"],
        input: Type.Object({
          name: Type.String({ minLength: 1 }),
          to: Type.Union([Type.Literal("global"), Type.Literal("project")], { description: "global: for every project; project: this project's own" }),
          replace: Type.Optional(Type.Boolean({ description: "Replace a Skill of the same name there" })),
        }),
        preview: async (input, context) => {
          const project = await placeOf(true, context.cwd);
          const name = project.scope === "project" ? path.basename(project.root) : "";
          const text = input.to === "global" ? `Make ${input.name}, ${name}'s own, a Skill for every project (${path.join(placeFolder(home, { scope: "global" }), input.name)})` : `Make ${input.name}, a Skill for every project, only ${name}'s (${path.join(placeFolder(home, project), input.name)})`;
          return { text, data: { name: input.name, to: input.to } };
        },
        run: async (input, context) => {
          const project = await placeOf(true, context.cwd);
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
          return {
            text: `Publish ${what} to the public repository ${repository} (${files.length} file${files.length === 1 ? "" : "s"}) with a release; the Skills market lists it as ${id} in about half an hour.`,
            data: { login, repository: `https://${repository}`, id, names: skills.map((skill) => skill.name), files: files.length },
          };
        },
        run: async (input, context) => {
          const { skills, collection, options, others } = await publishing(input, context.cwd);
          const published = await GitHubAccount.for(home).session((github) => publish(github, skills, collection, others, options));
          return {
            text: published.unchanged ? `${published.id} hasn't changed since its last release (${published.repository}).` : `Published ${published.id}: ${published.release}. The Skills market lists it in about half an hour.`,
            data: published,
          };
        },
      }),
      defineEntry({
        name: "skill_market",
        command: ["skill", "market"],
        summary: "List the Skills market's Skills and collections, which `omg skill add <publisher/name>` installs",
        description: "OhMyGame's Skills market (skills.url; off turns it off): official Skills and the community's from GitHub, by category. The last one read serves for half an hour, and when the market can't be reached, saying so. Pictures are addresses on the market's own host.",
        risk: "read",
        scope: "global",
        input: Type.Object({ refresh: Type.Optional(Type.Boolean({ description: "Read the market again now" })) }),
        run: async (input) => {
          const url = marketUrl(config.get("skills.url").value);
          if (!url) return { text: "The Skills market is turned off (skills.url is off).", data: { off: true } };
          const read = await readMarket(home, url, input.refresh ?? false);
          // Pictures only from the market's own host, as its archives.
          const origin = new URL(url).origin;
          const picture = (file: string | undefined) => {
            if (!file) return undefined;
            try {
              const address = new URL(file, read.from);
              return address.origin === origin ? address.href : undefined;
            } catch {
              return undefined;
            }
          };
          const pictures = <T extends { cover?: string; motion?: string }>(item: T): T => {
            const { cover, motion, ...rest } = item;
            const still = picture(cover);
            const moving = picture(motion);
            return { ...rest, ...(still ? { cover: still } : {}), ...(moving ? { motion: moving } : {}) } as T;
          };
          const index: MarketIndex = { ...read.index, collections: read.index.collections.map(pictures), skills: read.index.skills.map(pictures) };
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
        }),
        run: async (input, context) => {
          const project = context.cwd ? await findProject(context.cwd) : undefined;
          const named = listSkills(home, project).filter((skill) => skill.name === input.name && (!input.scope || skill.scope === input.scope) && (!input.plugin || skill.plugin === input.plugin));
          const skill = named.find((each) => each.on) ?? named[0];
          if (!skill) throw new EngineError("not_found", `No Skill ${input.name}${input.scope ? ` (${input.scope})` : ""} here`, { next: "omg skill list" });
          const files = filesOf(skill.folder);
          const file = input.file ?? "SKILL.md";
          if (!files.includes(file)) throw new EngineError("not_found", `${skill.name} has no ${file}`, { next: `omg skill show ${skill.name}` });
          const folderReal = realpathSync(skill.folder);
          const targetReal = realpathSync(path.join(skill.folder, file));
          if (!isWithinPath(folderReal, targetReal)) {
            throw new EngineError("invalid_input", `${file} points outside ${skill.name}`);
          }
          const bytes = readFileSync(targetReal);
          // Text a page can show: not too large, and no NUL byte (a picture, an archive).
          const text = bytes.length <= MAX_SHOWN && !bytes.includes(0) ? bytes.toString("utf8") : undefined;
          const mime = text === undefined && bytes.length <= MAX_IMAGE_SHOWN ? imageMime(bytes) : undefined;
          const image = mime ? `data:${mime};base64,${bytes.toString("base64")}` : undefined;
          const stats = folderStats(skill.folder);
          const detailed = { ...withRecords(project, cachedVersions())(skill), size: stats.size, scripts: stats.scripts };
          return {
            text: text ?? `${file}: ${bytes.length} bytes, not text`,
            data: { skill: detailed, file, size: bytes.length, ...(text !== undefined ? { text } : {}), ...(image ? { image } : {}), files },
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
          const staged = await stageSource(home, input.source, context.cwd, market);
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
          const staged = await stageSource(home, input.source, context.cwd, market);
          try {
            const { skills } = choose(staged, input.names, home, place);
            const folders = await install(home, place, staged, skills, input.replace ?? false);
            notifyChanged(place.scope === "project" ? place.root : undefined);
            return { text: `Installed ${skills.map((skill) => skill.name).join(", ")} ${where(place)}`, data: { place: place.scope, skills: skills.map((skill, at) => ({ name: skill.name, folder: folders[at] })) } };
          } finally {
            staged.done();
            // A page's uploaded ZIP (PUT /v1/uploads) is consumed once when installed.
            const resolved = path.resolve(context.cwd ?? process.cwd(), expandTilde(input.source));
            if (path.dirname(resolved) === path.join(home, UPLOADS)) rmSync(resolved, { force: true });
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
          project: Type.Optional(Type.Boolean({ description: "Check this project's own Skills instead of every project's" })),
        }),
        preview: async (input, context) => {
          const { place, items } = await outdated(input, context.cwd);
          if (!items.length) return undefined;
          const updates = items.map(({ name, folder, record, listed }) => ({
            name,
            id: record.id!,
            from: record.version!,
            to: listed.release.version,
            modified: isSkillModified(folder, record.sha256),
          }));
          const lines = updates.map((each) => `${each.name} (${each.id}): ${each.from} → ${each.to}${each.modified ? " (edited locally; updating will overwrite local changes)" : ""}`);
          return { text: `Update ${updates.length === 1 ? "this Skill" : `these ${updates.length} Skills`} ${where(place)}:\n${lines.join("\n")}`, data: { place: place.scope, updates } };
        },
        run: async (input, context) => {
          const { place, items } = await outdated(input, context.cwd);
          const updated: { name: string; id: string; from: string; to: string }[] = [];
          for (const { name, folder, record, listed } of items) {
            const staged = await stageMarketSkill(home, listed);
            try {
              // Revalidate after download in case the Skill was removed or reinstalled concurrently.
              const current = recordOf(home, place, name);
              if (!current || current.id !== record.id || current.version !== record.version || !existsSync(path.join(folder, "SKILL.md"))) continue;
              await install(home, place, staged, staged.skills, true);
              updated.push({ name: listed.name, id: listed.id, from: record.version!, to: listed.release.version });
            } finally {
              staged.done();
            }
          }
          if (!updated.length) return { text: input.name ? `${input.name} is already up to date.` : `All market Skills ${where(place)} are up to date.`, data: { updated } };
          notifyChanged(place.scope === "project" ? place.root : undefined);
          return { text: updated.map((each) => `Updated ${each.name} (${each.from} → ${each.to})`).join("\n"), data: { updated } };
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
          const named = listSkills(home, project).filter((skill) => skill.name === input.name && (!input.scope || skill.scope === input.scope) && (!input.plugin || skill.plugin === input.plugin));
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
            const global = listSkills(home).find((skill) => skill.scope === "global" && skill.name === input.name);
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
          const skills = listSkills(home, root);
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
          const unstarredPlugin = shared.scope === "plugin" && Boolean(shared.plugin) && !activePlugins.has(shared.plugin!);
          await changeSettings(root, (settings) => {
            const current = settings.skills && typeof settings.skills === "object" && !Array.isArray(settings.skills) ? { ...(settings.skills as Record<string, unknown>) } : {};
            if (input.enabled) {
              if (unstarredPlugin) current[input.name] = true;
              else delete current[input.name];
            } else {
              if (unstarredPlugin) delete current[input.name];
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
          const folder = remove(home, place, input.name);
          notifyChanged(place.scope === "project" ? place.root : undefined);
          return { text: `Removed ${input.name} ${where(place)}`, data: { name: input.name, folder } };
        },
      }),
    );
    return { stop: async () => {} };
  };
}
