// Skills: the ones agents get in a project and outside one (skills/library.ts, skills/module.ts).
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { EngineClient } from "../packages/client/src/index.ts";
import { projectModule, skillsModule, startEngine, type RunningEngine } from "../packages/engine/src/index.ts";

let temp: string;
let home: string;
let game: string;
let engine: RunningEngine;

const skill = (folder: string, name: string, front: string) => {
  mkdirSync(path.join(folder, name), { recursive: true });
  writeFileSync(path.join(folder, name, "SKILL.md"), `---\n${front}\n---\nDo it.\n`);
};

beforeEach(async () => {
  temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-skills-")));
  home = path.join(temp, "home");
  game = path.join(temp, "game");
  mkdirSync(game);
  engine = await startEngine({ home, modules: [projectModule(), skillsModule()] });
});

afterEach(async () => {
  await engine.close();
  rmSync(temp, { recursive: true, force: true });
});

const list = async (cwd: string) => {
  const result = await new EngineClient({ url: engine.url, token: engine.token, cwd }).run("skill_list");
  return { text: result.text, skills: (result.data as { skills: { name: string; scope: string; on: boolean; off?: string; agents: string[]; description: string }[] }).skills };
};

test("lists OhMyGame's own, the ones for every project and the project's, and which apply there", async () => {
  skill(path.join(home, "skills"), "hit-feel", "name: hit-feel\ndescription: >\n  Makes hits feel heavy:\n  shake, pause, flash.");
  skill(path.join(home, "skills"), "pixel", "name: pixel\ndescription: 'Pixel art, the ''proper'' way'");
  skill(path.join(home, "skills"), "muted", 'name: muted\ndescription: "Off in the game"');
  // Not Skills: no SKILL.md name, a hidden folder.
  skill(path.join(home, "skills"), "nameless", "description: none");
  skill(path.join(home, "skills"), ".staging", "name: staging");
  writeFileSync(path.join(game, "ohmygame.json"), JSON.stringify({ skills: { muted: false, pixel: true } }));
  skill(path.join(game, ".agents/skills"), "pixel", "name: pixel\ndescription: This game's pixels");
  skill(path.join(game, ".claude/skills"), "only-claude", "name: only-claude\ndescription: Claude's");

  const inside = await list(path.join(game));
  expect(inside.skills.map(({ name, scope, on, off, agents }) => ({ name, scope, on, ...(off ? { off } : {}), agents: agents.join(" ") }))).toEqual([
    { name: "ohmygame", scope: "builtin", on: true, agents: "claude codex pi" },
    { name: "hit-feel", scope: "global", on: true, agents: "claude codex pi" },
    { name: "muted", scope: "global", on: false, off: "turned-off", agents: "claude codex pi" },
    { name: "pixel", scope: "global", on: false, off: "shadowed", agents: "claude codex pi" },
    { name: "pixel", scope: "project", on: true, agents: "claude codex pi" },
    { name: "only-claude", scope: "project", on: true, agents: "claude" },
  ]);
  expect(inside.skills.find((each) => each.name === "hit-feel")?.description).toBe("Makes hits feel heavy: shake, pause, flash.");
  expect(inside.skills.filter((each) => each.name === "pixel").map((each) => each.description)).toEqual(["Pixel art, the 'proper' way", "This game's pixels"]);
  expect(inside.text).toContain("muted  every project (off here)");
  expect(inside.text).toContain("only-claude  this project, Claude Code only");

  // Outside a project: OhMyGame's and the ones for every project, all on.
  const outside = await list(temp);
  expect(outside.skills.map((each) => `${each.name}:${each.on}`)).toEqual(["ohmygame:true", "hit-feel:true", "muted:true", "pixel:true"]);
});
