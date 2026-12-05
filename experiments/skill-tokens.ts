// M27 task 9: what Skills cost an agent on every turn. Asks real Claude Code and Codex for one short reply with no
// Skills, with OhMyGame's own, and with ten more of short or long descriptions, and reads the input tokens each
// reports. Skills reach Claude Code as Next hands them over (a plugin of the chat's own, --plugin-dir) and Codex
// from the project's .agents/skills.
//
//   node experiments/skill-tokens.ts [claude|codex ...]
//
// Everything is in a temp folder outside any git repository; Codex gets a temp CODEX_HOME with only a copy of
// auth.json, and Claude Code's record of the folder (~/.claude/projects/<folder>) is deleted afterwards. Spends a
// few cents of the person's plans: eight short turns.
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const agents = process.argv.slice(2).length ? process.argv.slice(2) : ["claude", "codex"];
const work = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-skill-tokens-")));
const PROMPT = "Reply with just the word OK.";

const SHORT = "Tunes how hits feel in an action game: hit pause, screen shake and flashes. Use when hits feel weak or floaty.";
const LONG = `${SHORT} ${"It covers the length of the pause for each kind of hit, how far and how long the camera shakes, which sprites flash and for how many frames, knockback curves, and how to keep all of this readable when many hits land at once. ".repeat(4)}`.slice(0, 1000);
const BODY = "# Steps\n\n" + "1. Read the game's hit code and list every place a hit lands.\n".repeat(40);

/** Ten Skills of this description, as folders in `folder`. */
function samples(folder: string, description: string): string[] {
  return Array.from({ length: 10 }, (_, at) => {
    const name = `sample-${String(at + 1).padStart(2, "0")}`;
    mkdirSync(path.join(folder, name), { recursive: true });
    writeFileSync(path.join(folder, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\n${BODY}`);
    return name;
  });
}

type Arm = { name: string; skills: "none" | "ohmygame" | "short" | "long" };
const ARMS: Arm[] = [
  { name: "none", skills: "none" },
  { name: "ohmygame", skills: "ohmygame" },
  { name: "ohmygame + 10 short", skills: "short" },
  { name: "ohmygame + 10 long", skills: "long" },
  { name: "none again", skills: "none" },
];

/** A folder holding the arm's Skills, one folder each. */
function skillsFor(arm: Arm, folder: string): string {
  mkdirSync(folder, { recursive: true });
  if (arm.skills !== "none") cpSync(path.join(root, "skills/ohmygame"), path.join(folder, "ohmygame"), { recursive: true });
  if (arm.skills === "short") samples(folder, SHORT);
  if (arm.skills === "long") samples(folder, LONG);
  return folder;
}

function claude(arm: Arm, at: number): number {
  const project = path.join(work, `claude-${at}`);
  mkdirSync(project);
  const args = ["-p", PROMPT, "--output-format", "stream-json", "--verbose", "--strict-mcp-config", "--max-turns", "1"];
  if (arm.skills !== "none") {
    // As Next does: a plugin of the chat's own named ohmygame.
    const plugin = path.join(work, `claude-plugin-${at}`);
    skillsFor(arm, path.join(plugin, "skills"));
    mkdirSync(path.join(plugin, ".claude-plugin"));
    writeFileSync(path.join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "ohmygame", version: "1.0.0", description: "OhMyGame's Skills for this project" }));
    args.push("--plugin-dir", plugin);
  }
  try {
    const out = execFileSync("claude", args, { cwd: project, encoding: "utf8", maxBuffer: 64 << 20 });
    const result = out
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find((event) => event.type === "result");
    const usage = result.usage;
    return usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
  } finally {
    // Claude Code's record of the folder.
    rmSync(path.join(os.homedir(), ".claude/projects", project.replace(/[^A-Za-z0-9]/g, "-")), { recursive: true, force: true });
  }
}

const codexHome = path.join(work, "codex-home");
function codex(arm: Arm, at: number): number {
  if (!existsSync(codexHome)) {
    mkdirSync(codexHome);
    copyFileSync(path.join(os.homedir(), ".codex/auth.json"), path.join(codexHome, "auth.json"));
  }
  const project = path.join(work, `codex-${at}`);
  mkdirSync(project);
  if (arm.skills !== "none") skillsFor(arm, path.join(project, ".agents/skills"));
  const out = execFileSync("codex", ["exec", "--json", "--skip-git-repo-check", "-s", "read-only", PROMPT], { cwd: project, encoding: "utf8", env: { ...process.env, CODEX_HOME: codexHome }, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20 });
  const done = out
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .find((event) => event.type === "turn.completed");
  return done.usage.input_tokens;
}

try {
  const rows: string[] = [];
  for (const agent of agents) {
    ARMS.forEach((arm, at) => {
      const tokens = agent === "claude" ? claude(arm, at) : codex(arm, at);
      rows.push(`${agent}\t${arm.name}\t${tokens}`);
      console.log(rows.at(-1));
    });
  }
  console.log(`\ndescriptions: short ${SHORT.length} characters, long ${LONG.length}; ohmygame's SKILL.md body is never read here`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
