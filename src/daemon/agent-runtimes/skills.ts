import { cp, mkdir, readdir, lstat, realpath } from "node:fs/promises";
import path from "node:path";
import {
  isBuiltInAgentRuntimeId,
  type AgentRuntimeId,
  type BuiltInAgentRuntimeId,
} from "../../shared/agent-runtimes.js";
import { skillMentionRanges } from "../../shared/skill-mentions.js";

const STAGED_SKILLS: Record<BuiltInAgentRuntimeId, string> = {
  // Claude Code reads Skills from a plugin of the session's own.
  "claude-code-cli": path.join("claude-plugin", "skills"),
  "codex-cli": "codex-skills",
  "opencode-cli": "opencode-skills",
};

/** Where a session's Skills are staged inside its private folder, the only app data its agent may read. */
export function stagedSkillsRoot(
  runtime: AgentRuntimeId,
  privateDirectory: string,
): string {
  return path.join(
    privateDirectory,
    isBuiltInAgentRuntimeId(runtime) ? STAGED_SKILLS[runtime] : "skills",
  );
}

/**
 * Copies Skill folders into a folder of the session's own, where a CLI is
 * told to look. Symbolic links are excluded so staging cannot copy credential
 * files from outside the Skill or expose the plugin's installation. Names keep the first
 * Skill that has them, as Pi does.
 */
export async function stageSkills(
  directories: readonly string[],
  target: string,
): Promise<string[]> {
  await mkdir(target, { recursive: true, mode: 0o700 });
  const staged: string[] = [];
  const names = new Set<string>();
  for (const directory of directories) {
    const name = path.basename(directory);
    if (!name || names.has(name)) continue;
    try {
      if (!(await lstat(path.join(directory, "SKILL.md"))).isFile()) continue;
    } catch {
      continue;
    }
    names.add(name);
    const real = await realpath(directory);
    await cp(real, path.join(target, name), {
      recursive: true,
      dereference: false,
      filter: async (source) => !forPeopleOnly(path.relative(real, source)) && !(await lstat(source)).isSymbolicLink(),
      force: true,
    });
    staged.push(name);
  }
  return staged;
}

/**
 * A Skill's cover image and `preview/` folder, which its page shows and its
 * agent never reads, so they aren't copied for it. See docs/skills.md.
 */
function forPeopleOnly(relative: string): boolean {
  const parts = relative.split(path.sep);
  return parts[0] === "preview" || (parts.length === 1 && /^cover\.[a-z0-9]+$/i.test(parts[0]!));
}

/** The Skill folders inside a folder of Skills, such as OhMyGame's own in the Pi agent folder. */
export async function skillFolders(root: string): Promise<string[]> {
  try {
    const entries = await readdir(root, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(root, entry.name));
  } catch {
    return [];
  }
}

/**
 * The Skills a message names as `$name`, anywhere and any number, in the order
 * they first appear. Only names the agent has count, so `$5` stays text.
 */
export function invokedSkills(text: string, available: Iterable<string>): string[] {
  return [...new Set(skillMentionRanges(text, available).map((range) => range.name))];
}

/** Asks an agent that loads Skills itself, with its Skill tool, to load the named ones. */
export function skillInstruction(names: readonly string[]): string {
  return `Load and follow these Skills before you answer: ${names.join(", ")}.`;
}
