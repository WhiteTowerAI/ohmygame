// Skills: standard Agent Skills folders (agentskills.io), as OhMyGame's (docs/research/skills.zh-CN.md). OhMyGame's
// own comes with Next; one for every project is in the engine's `skills/`; a project's own is in its `.agents/skills/`.
// A project turns one for every project off in its ohmygame.json (`"skills": { "name": false }`), and its own wins over
// one of the same name. Each chat hands the ones in effect to its agent (`sessionSkills`, then the drivers).
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SKILL_NAME_MAX = 64;
export const PROJECT_SKILLS = path.join(".agents", "skills");

/** Where a Skill comes from: with Next, for every project, this project's own. */
export type SkillScope = "builtin" | "global" | "project";

export interface Skill {
  name: string;
  description: string;
  scope: SkillScope;
  /** Its folder, holding SKILL.md. */
  folder: string;
  /** Loaded in this project: not turned off there, and not hidden by the project's own of that name. */
  on: boolean;
  /** Why it isn't, when it isn't. */
  off?: "turned-off" | "shadowed";
  /** The agents that get it: every one for those Next hands over, only Claude Code for a project's `.claude/skills`. */
  agents: AgentName[];
}

export type AgentName = "claude" | "codex" | "pi";
const EVERY_AGENT: AgentName[] = ["claude", "codex", "pi"];

/** The `name` and `description` of a SKILL.md's front matter; undefined when it has none or no name. */
export function readSkill(folder: string): { name: string; description: string } | undefined {
  let text: string;
  try {
    text = readFileSync(path.join(folder, "SKILL.md"), "utf8");
  } catch {
    return undefined;
  }
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  if (front === undefined) return undefined;
  const fields = frontMatter(front);
  const name = fields.name?.trim();
  if (!name) return undefined;
  return { name, description: (fields.description ?? "").trim() };
}

/**
 * The top-level text fields of YAML front matter: `key: value`, quoted or not, and `>` or `|` blocks. Enough for a
 * Skill's name and description; nested maps (`metadata`) are skipped.
 */
function frontMatter(yaml: string): Record<string, string> {
  const fields: Record<string, string> = {};
  const lines = yaml.split(/\r?\n/);
  for (let at = 0; at < lines.length; at++) {
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[at]!);
    if (!match) continue;
    const [, key, raw] = match as unknown as [string, string, string];
    let value = raw.trim();
    if (/^[>|][+-]?$/.test(value)) {
      const block: string[] = [];
      while (at + 1 < lines.length && (/^\s+\S/.test(lines[at + 1]!) || lines[at + 1] === "")) block.push(lines[++at]!.trim());
      value = value.startsWith(">") ? block.join(" ").replace(/\s+/g, " ") : block.join("\n");
    } else if (/^"(.*)"$/.test(value)) value = JSON.parse(value) as string;
    else if (/^'(.*)'$/.test(value)) value = value.slice(1, -1).replaceAll("''", "'");
    fields[key] = value;
  }
  return fields;
}

/** OhMyGame's own Skill (how to use `omg`): in a source checkout the repository's, in the package a copy beside the bundle. */
export function builtinSkill(): string | undefined {
  for (const candidate of ["../../../../skills/ohmygame/", "./skills/ohmygame/"]) {
    const folder = fileURLToPath(new URL(candidate, import.meta.url));
    if (existsSync(path.join(folder, "SKILL.md"))) return path.resolve(folder);
  }
  return undefined;
}

export const globalSkills = (home: string) => path.join(home, "skills");

/** The Skill folders in `root`, by name, each with a SKILL.md naming it. */
function skillsIn(root: string): { name: string; description: string; folder: string }[] {
  let names: string[];
  try {
    names = readdirSync(root).sort();
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const folder = path.join(root, name);
    if (name.startsWith(".") || !statSync(folder, { throwIfNoEntry: false })?.isDirectory()) return [];
    const skill = readSkill(folder);
    return skill ? [{ ...skill, name, folder }] : [];
  });
}

/** The Skills a project turns off, from its ohmygame.json's `skills`. */
export function turnedOff(project: string): Set<string> {
  try {
    const skills = (JSON.parse(readFileSync(path.join(project, "ohmygame.json"), "utf8")) as { skills?: unknown }).skills;
    if (!skills || typeof skills !== "object") return new Set();
    return new Set(Object.entries(skills).flatMap(([name, on]) => (on === false ? [name] : [])));
  } catch {
    return new Set();
  }
}

/** Every Skill there is for `project` (or outside one), the ones that don't apply included. */
export function listSkills(home: string, project?: string): Skill[] {
  const own = project ? skillsIn(path.join(project, PROJECT_SKILLS)) : [];
  const ownNames = new Set(own.map((skill) => skill.name));
  const off = project ? turnedOff(project) : new Set<string>();
  const shared = (scope: "builtin" | "global") => (skill: { name: string; description: string; folder: string }): Skill => {
    const why = off.has(skill.name) ? ("turned-off" as const) : ownNames.has(skill.name) ? ("shadowed" as const) : undefined;
    return { ...skill, scope, on: !why, ...(why ? { off: why } : {}), agents: EVERY_AGENT };
  };
  const builtin = builtinSkill();
  const builtins = builtin ? [{ ...(readSkill(builtin) ?? { name: "ohmygame", description: "" }), name: "ohmygame", folder: builtin }] : [];
  const globals = skillsIn(globalSkills(home)).filter((skill) => skill.name !== "ohmygame");
  // Claude Code reads a project's .claude/skills itself (`omg setup claude` puts OhMyGame's there): listed, not handed over.
  const listed = new Set([...own, ...builtins, ...globals].map((skill) => skill.name));
  const claudes = project ? skillsIn(path.join(project, ".claude", "skills")).filter((skill) => !listed.has(skill.name)) : [];
  return [
    ...builtins.map(shared("builtin")),
    ...globals.map(shared("global")),
    ...own.map((skill) => ({ ...skill, scope: "project" as const, on: true, agents: EVERY_AGENT })),
    ...claudes.map((skill) => ({ ...skill, scope: "project" as const, on: true, agents: ["claude" as const] })),
  ];
}

/** The folders of the Skills a chat in `project` hands to its agent. */
export function sessionSkills(home: string, project: string): string[] {
  return listSkills(home, project)
    .filter((skill) => skill.on && skill.agents.length === EVERY_AGENT.length)
    .map((skill) => skill.folder);
}

/**
 * Copies Skill folders into `target`, one per name (the first wins), for an agent told to look there: without
 * symbolic links, so staging can't copy files from outside a Skill. Returns the names staged.
 */
export function stageSkills(folders: readonly string[], target: string): string[] {
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true, mode: 0o700 });
  const staged: string[] = [];
  for (const folder of folders) {
    const name = path.basename(folder);
    if (staged.includes(name) || !existsSync(path.join(folder, "SKILL.md"))) continue;
    // The folder itself may be a link (a Skill linked in by hand); what's inside may not.
    cpSync(realpathSync(folder), path.join(target, name), { recursive: true, filter: (source) => lstatSync(source, { throwIfNoEntry: false })?.isSymbolicLink() === false });
    staged.push(name);
  }
  return staged;
}

