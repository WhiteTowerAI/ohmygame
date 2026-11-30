import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { isBuiltInAgentRuntimeId, type AgentRuntimeId, type BuiltInAgentRuntimeId } from "../../shared/agent-runtimes.js";

/** A Skill, or a command, from the project's own folders that a coding agent loads by itself. */
export interface ProjectSkill {
  /** The token used to invoke the Skill. OpenCode uses its path-derived ID. */
  name: string;
  displayName?: string;
  description: string;
  /** Its `SKILL.md`, or the command's own file. */
  file: string;
  /** Only the person may start it (`disable-model-invocation`), so the agent's own tool refuses it. */
  userOnly: boolean;
}

/**
 * The project folders each agent reads Skills from by itself, first one first.
 * Claude Code also starts `.claude/commands/<name>.md` as `/name`. Codex was
 * checked with its app server's `skills/list`; OpenCode reads Claude Code's and
 * the shared `.agents` folders unless told not to, and OhMyGame does not.
 */
const PROJECT_SKILLS: Record<BuiltInAgentRuntimeId, { skills: string[]; commands: string[] }> = {
  "claude-code-cli": { skills: [".claude/skills"], commands: [".claude/commands"] },
  "codex-cli": { skills: [".agents/skills", ".codex/skills"], commands: [] },
  "opencode-cli": { skills: [".opencode/skills", ".opencode/skill", ".claude/skills", ".agents/skills"], commands: [] },
};

/** Names a message can carry as `$name`, as `skillMentionRanges` reads them. */
const MENTIONABLE = /^[a-zA-Z0-9](?:[a-zA-Z0-9._-]*[a-zA-Z0-9_-])?$/;

/**
 * The project's own Skills the runtime's agent loads, one per name. An agent
 * OhMyGame does not ship has none here: its folders are not known.
 */
export async function loadProjectSkills(runtime: AgentRuntimeId, workspacePath: string): Promise<ProjectSkill[]> {
  if (!isBuiltInAgentRuntimeId(runtime)) return [];
  const folders = PROJECT_SKILLS[runtime];
  const found: ProjectSkill[] = [];
  for (const root of folders.skills) {
    const directory = path.join(workspacePath, root);
    if (runtime === "opencode-cli") {
      const byId = new Map<string, ProjectSkill>();
      for (const file of (await openCodeSkillFiles(directory)).sort()) {
        const id = path.basename(file) === "SKILL.md" ? path.basename(path.dirname(file)) : path.basename(file, ".md");
        for (const skill of await read(file, id, "opencode")) byId.set(skill.name, skill);
      }
      found.push(...byId.values());
      continue;
    }
    for (const entry of await entries(directory))
      if (entry.isDirectory() || entry.isSymbolicLink())
        found.push(...await read(path.join(directory, entry.name, "SKILL.md"), entry.name));
  }
  for (const root of folders.commands)
    for (const entry of await entries(path.join(workspacePath, root)))
      if ((entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(".md"))
        found.push(...await read(path.join(workspacePath, root, entry.name), entry.name.slice(0, -3), "command"));
  const names = new Set<string>();
  return found.filter((skill) => !names.has(skill.name) && Boolean(names.add(skill.name)));
}

async function entries(directory: string) {
  try {
    return (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

const OPEN_CODE_IGNORED_SKILL_ENTRIES = new Set(["node_modules", "venv", "__pycache__"]);

// OpenCode 2.x accepts flat Markdown at the root and searches up to six
// levels for SKILL.md. A directory with its own Skill ends that search branch.
async function openCodeSkillFiles(directory: string, depth = 0): Promise<string[]> {
  const children = await Promise.all((await entries(directory))
    .filter((entry) => !entry.name.startsWith(".") && !OPEN_CODE_IGNORED_SKILL_ENTRIES.has(entry.name))
    .map(async (entry) => {
      const file = path.join(directory, entry.name);
      const info = entry.isSymbolicLink() ? await stat(file).catch(() => undefined) : entry;
      return { name: entry.name, file, isFile: info?.isFile(), isDirectory: info?.isDirectory() };
    }));
  const skill = children.find((child) => child.isFile && child.name === "SKILL.md");
  if (skill) return [skill.file];

  const flat = depth === 0 ? children.filter((child) => child.isFile && child.name.endsWith(".md")).map((child) => child.file) : [];
  if (depth === 6) return flat;
  const nested = await Promise.all(children.filter((child) => child.isDirectory).map((child) => openCodeSkillFiles(child.file, depth + 1)));
  return [...flat, ...nested.flat()];
}

async function read(file: string, fallbackName: string, kind: "skill" | "command" | "opencode" = "skill"): Promise<ProjectSkill[]> {
  let content: string;
  try {
    content = await readFile(file, "utf8");
  } catch {
    return [];
  }
  let frontmatter: Record<string, unknown> = {};
  let body = content;
  try {
    ({ frontmatter, body } = parseFrontmatter(content));
  } catch {
    // An agent skips a Skill whose frontmatter it cannot read, so the list does too.
    if (kind !== "command") return [];
  }
  const label = typeof frontmatter.name === "string" ? frontmatter.name.trim() : undefined;
  const name = kind === "skill" ? label ?? fallbackName : fallbackName;
  const displayName = kind === "opencode" && label !== name ? label : undefined;
  if (!MENTIONABLE.test(name) || flag(frontmatter["user-invocable"]) === false) return [];
  const description = typeof frontmatter.description === "string" && frontmatter.description.trim()
    ? frontmatter.description.trim()
    : kind === "command" ? body.split("\n").map((line) => line.trim()).find(Boolean) ?? "" : "";
  return [{ name, ...(displayName ? { displayName } : {}), description, file, userOnly: flag(frontmatter["disable-model-invocation"]) === true }];
}

function flag(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
}
