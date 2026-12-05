// The Skills entries (`omg skill …`), the only way the web UI reaches Skills. See library.ts and
// docs/research/skills.zh-CN.md.
import { rmSync } from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import { defineEntry } from "../entry.ts";
import type { EngineModule } from "../module.ts";
import { findProject } from "../project/paths.ts";
import { listSkills, type Skill } from "./library.ts";

/** Where each chat's agent gets its Skills copied: one folder per chat, made again each time its agent starts. */
export const stagingFolder = (home: string, chat: string) => path.join(home, "chat-skills", chat);

const SCOPE_WORDS: Record<Skill["scope"], string> = { builtin: "comes with Next", global: "every project", project: "this project" };

export function skillsModule(): EngineModule {
  return ({ home, catalog }) => {
    // Copies left by agents of an engine that stopped; each agent stages its own again when it starts.
    rmSync(path.join(home, "chat-skills"), { recursive: true, force: true });
    catalog.register(
      defineEntry({
        name: "skill_list",
        command: ["skill", "list"],
        summary: "List the Skills agents get here: OhMyGame's own, the ones for every project and this project's",
        description: "A project's own Skills are in .agents/skills; one of the same name hides the one for every project, and the project's ohmygame.json can turn one for every project off. Outside a project, only the ones for every project.",
        risk: "read",
        scope: "global",
        input: Type.Object({}),
        run: async (_input, context) => {
          const project = context.cwd ? await findProject(context.cwd) : undefined;
          const skills = listSkills(home, project);
          const text = skills.length
            ? skills
                .map((skill) => {
                  const where = SCOPE_WORDS[skill.scope] + (skill.agents.length === 1 ? ", Claude Code only" : "");
                  const off = skill.off === "turned-off" ? " (off here)" : skill.off === "shadowed" ? " (this project's own of the name instead)" : "";
                  return `${skill.name}  ${where}${off}${skill.description ? `\n  ${skill.description}` : ""}`;
                })
                .join("\n")
            : "No Skills.";
          return { text, data: { skills, ...(project ? { project } : {}) } };
        },
      }),
    );
    return { stop: async () => {} };
  };
}
