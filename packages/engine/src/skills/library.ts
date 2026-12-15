// Skills: standard Agent Skills folders (agentskills.io), as OhMyGame's. OhMyGame's
// own comes with OhMyGame; an installed plugin brings its own (its manifest's `skills`); one for every project is in the
// engine's `skills/`; a project's own is in its `.agents/skills/`. A project turns one of the others off in its
// ohmygame.json (`"skills": { "name": false }`). Of the same name, the project's wins, then the one for every project,
// then a plugin's. Each chat hands the ones in effect to its agent (`sessionSkills`, then the drivers).
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { openProjectPlugins } from "../plugins/pages.ts";
import { projectPlugins } from "../project/paths.ts";

export const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SKILL_NAME_MAX = 64;
export const PROJECT_SKILLS = path.join(".agents", "skills");

/** Where a Skill comes from: with OhMyGame, with a plugin, for every project, this project's own. */
export type SkillScope = "builtin" | "plugin" | "global" | "project";

export interface Skill {
  name: string;
  description: string;
  scope: SkillScope;
  /** The plugin it comes with, for a plugin's. */
  plugin?: string;
  /** Its folder, holding SKILL.md. */
  folder: string;
  /** Loaded in this project: not turned off there, and not hidden by another of that name. */
  on: boolean;
  /** Why it isn't, when it isn't. */
  off?: "disabled" | "turned-off" | "shadowed" | "unstarred";
  /** The agents that get it: every one for those OhMyGame hands over, only Claude Code for a project's `.claude/skills`. */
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
  return readSkillText(text);
}

/** `readSkill` of a SKILL.md's text. */
export function readSkillText(text: string): { name: string; description: string } | undefined {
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
    } else if (/^"(.*)"$/.test(value)) {
      try {
        value = JSON.parse(value) as string;
      } catch {
        value = value.slice(1, -1);
      }
    } else if (/^'(.*)'$/.test(value)) value = value.slice(1, -1).replaceAll("''", "'");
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
function skillsIn(root: string): Found[] {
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

/** Explicit per-Skill overrides from a project's ohmygame.json `skills` (`false` turns off; `true` turns an unstarred plugin's Skill on). */
function skillOverrides(project: string): { on: Set<string>; off: Set<string> } {
  const on = new Set<string>();
  const off = new Set<string>();
  try {
    const skills = (JSON.parse(readFileSync(path.join(project, "ohmygame.json"), "utf8")) as { skills?: unknown }).skills;
    if (!skills || typeof skills !== "object") return { on, off };
    for (const [name, value] of Object.entries(skills)) {
      if (value === false) off.add(name);
      else if (value === true) on.add(name);
    }
  } catch {
    // Missing or unreadable ohmygame.json leaves defaults in place.
  }
  return { on, off };
}

/** The Skills a project turns off, from its ohmygame.json's `skills`. */
export function turnedOff(project: string): Set<string> {
  return skillOverrides(project).off;
}

/** Plugins active on `project`'s workbench: starred in ohmygame.json or currently open as a project panel. */
export function activeProjectPlugins(home: string, project: string): Set<string> {
  return new Set([...projectPlugins(project), ...openProjectPlugins(home, project)]);
}

/** The names of the Skills the plugin in `root` brings, from the folder its manifest's `skills` names. */
export function skillsOf(root: string, folder: unknown): string[] {
  return pluginFolder(root, folder).map((skill) => skill.name);
}

/** The Skills in a plugin's `skills` folder, which must be inside the plugin. */
function pluginFolder(root: string, folder: unknown): Found[] {
  if (typeof folder !== "string" || !path.resolve(root, folder).startsWith(path.resolve(root) + path.sep)) return [];
  return skillsIn(path.resolve(root, folder));
}

/** Global Skill names turned off across all projects in `<home>/skills.json`. */
export function disabledGlobalSkills(home: string): Set<string> {
  try {
    const disabled = (JSON.parse(readFileSync(path.join(home, "skills.json"), "utf8")) as { disabled?: unknown }).disabled;
    if (!Array.isArray(disabled)) return new Set();
    return new Set(disabled.filter((name): name is string => typeof name === "string"));
  } catch {
    return new Set();
  }
}

/** The Skills of the installed plugins (plugins.json), each plugin's from the folder its manifest's `skills` names. */
function pluginSkills(home: string): (Found & { plugin: string })[] {
  let installed: string[];
  try {
    const map = (JSON.parse(readFileSync(path.join(home, "plugins.json"), "utf8")) as { plugins?: Record<string, { disabled?: boolean }> }).plugins ?? {};
    installed = Object.entries(map).filter(([, value]) => !value?.disabled).map(([name]) => name).sort();
  } catch {
    return [];
  }
  return installed.flatMap((plugin) => {
    const root = path.join(home, "plugins", plugin);
    let folder: unknown;
    try {
      folder = (JSON.parse(readFileSync(path.join(root, "omg-plugin.json"), "utf8")) as { skills?: unknown }).skills;
    } catch {
      return [];
    }
    return pluginFolder(root, folder).map((skill) => ({ ...skill, plugin }));
  });
}

type Found = { name: string; description: string; folder: string };

/** Every Skill there is for `project` (or outside one), the ones that don't apply included. */
export function listSkills(home: string, project?: string): Skill[] {
  const overrides = project ? skillOverrides(project) : { on: new Set<string>(), off: new Set<string>() };
  const activePlugins = project ? activeProjectPlugins(home, project) : undefined;
  const disabledGlobals = disabledGlobalSkills(home);
  const builtin = builtinSkill();
  const builtins: Found[] = builtin ? [{ ...(readSkill(builtin) ?? { name: "ohmygame", description: "" }), name: "ohmygame", folder: builtin }] : [];
  const plugins = pluginSkills(home).filter((skill) => skill.name !== "ohmygame");
  const globals = skillsIn(globalSkills(home)).filter((skill) => skill.name !== "ohmygame");
  const own = project ? skillsIn(path.join(project, PROJECT_SKILLS)) : [];
  const globalActive = (skill: Found) => !disabledGlobals.has(skill.name);
  const pluginActive = (skill: Found & { plugin: string }) => !activePlugins || activePlugins.has(skill.plugin) || overrides.on.has(skill.name);
  // Of the same name the first here wins: the project's, then enabled global, then active plugins', then built-in, then disabled global and unstarred plugins'.
  const winners = new Map<string, Found>();
  for (const skill of [
    ...own,
    ...globals.filter(globalActive),
    ...plugins.filter(pluginActive),
    ...builtins,
    ...globals.filter((each) => !globalActive(each)),
    ...plugins.filter((each) => !pluginActive(each)),
  ]) {
    if (!winners.has(skill.name)) winners.set(skill.name, skill);
  }
  const shared = (scope: "builtin" | "plugin" | "global") => (skill: Found & { plugin?: string }): Skill => {
    const why =
      scope === "global" && disabledGlobals.has(skill.name)
        ? ("disabled" as const)
        : winners.get(skill.name) !== skill
          ? ("shadowed" as const)
          : overrides.off.has(skill.name)
            ? ("turned-off" as const)
            : scope === "plugin" && activePlugins && !activePlugins.has(skill.plugin!) && !overrides.on.has(skill.name)
              ? ("unstarred" as const)
              : undefined;
    return { ...skill, scope, on: !why, ...(why ? { off: why } : {}), agents: EVERY_AGENT };
  };
  // Claude Code reads a project's .claude/skills itself (`omg setup claude` puts OhMyGame's there): listed, not handed over.
  const claudes = project ? skillsIn(path.join(project, ".claude", "skills")).filter((skill) => !winners.has(skill.name)) : [];
  return [
    ...builtins.map(shared("builtin")),
    ...plugins.map(shared("plugin")),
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

