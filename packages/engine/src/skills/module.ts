// The Skills entries (`omg skill …`), the only way the web UI reaches Skills. See library.ts and
// docs/research/skills.zh-CN.md.
import { rmSync } from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import { defineEntry } from "../entry.ts";
import type { EngineModule } from "../module.ts";
import { findProject } from "../project/paths.ts";
import { EngineError } from "../errors.ts";
import { choose, install, type Place, placeFolder, recordOf, remove, stageSource } from "./install.ts";
import { listSkills, type Skill } from "./library.ts";
import { marketUrl, readMarket } from "./market.ts";

/** Where each chat's agent gets its Skills copied: one folder per chat, made again each time its agent starts. */
export const stagingFolder = (home: string, chat: string) => path.join(home, "chat-skills", chat);

const SCOPE_WORDS: Record<Skill["scope"], string> = { builtin: "comes with Next", plugin: "comes with a plugin", global: "every project", project: "this project" };

export function skillsModule(): EngineModule {
  return ({ home, catalog, config }) => {
    /** Every project's Skills, or with `project`, the project's own; a project needs a folder inside one. */
    const placeOf = async (project: boolean | undefined, cwd: string | undefined): Promise<Place> => {
      if (!project) return { scope: "global" };
      const root = cwd ? await findProject(cwd) : undefined;
      if (!root) throw new EngineError("invalid_input", "--project needs a folder inside a project", { next: "omg skill add <source> (for every project)" });
      return { scope: "project", root };
    };
    const where = (place: Place) => (place.scope === "global" ? "for every project" : `in ${path.basename(place.root)}`);
    /** The market's index, when it is on and can be read; for telling a market id from a GitHub repository. */
    const market = async () => {
      const url = marketUrl(config.get("skills.url").value);
      return url ? (await readMarket(home, url).catch(() => undefined))?.index : undefined;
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
        input: Type.Object({}),
        run: async (_input, context) => {
          const project = context.cwd ? await findProject(context.cwd) : undefined;
          const skills = listSkills(home, project).map((skill) => {
            const record = skill.scope === "global" ? recordOf(home, { scope: "global" }, skill.name) : skill.scope === "project" && project ? recordOf(home, { scope: "project", root: project }, skill.name) : undefined;
            return record ? { ...skill, source: record.source, ...(record.id ? { id: record.id, version: record.version } : {}) } : skill;
          });
          const text = skills.length
            ? skills
                .map((skill) => {
                  const where = (skill.plugin ? `comes with the plugin ${skill.plugin}` : SCOPE_WORDS[skill.scope]) + (skill.agents.length === 1 ? ", Claude Code only" : "");
                  const off = skill.off === "turned-off" ? " (off here)" : skill.off === "shadowed" ? " (this project's own of the name instead)" : "";
                  return `${skill.name}  ${where}${off}${skill.description ? `\n  ${skill.description}` : ""}`;
                })
                .join("\n")
            : "No Skills.";
          return { text, data: { skills, ...(project ? { project } : {}) } };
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
            const folders = install(home, place, staged, skills, input.replace ?? false);
            return { text: `Installed ${skills.map((skill) => skill.name).join(", ")} ${where(place)}`, data: { place: place.scope, skills: skills.map((skill, at) => ({ name: skill.name, folder: folders[at] })) } };
          } finally {
            staged.done();
          }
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
          return { text: `Removed ${input.name} ${where(place)}`, data: { name: input.name, folder } };
        },
      }),
    );
    return { stop: async () => {} };
  };
}
