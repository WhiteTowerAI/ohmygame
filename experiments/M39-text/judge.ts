// The blind grading (RESULT.md): another model reads each game in raw/blind/<id>/ (its files and last screenshot,
// nothing that says which run made it) and scores it out of 10 against H1's task. Codex runs read-only with its own
// CODEX_HOME (a copy of the sign-in, deleted afterwards), one game at a time. Writes raw/blind/<id>/grade.json.
//
//   node experiments/M39-text/judge.ts
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const blind = path.join(import.meta.dirname, "raw", "blind");
const task = readFileSync(path.join(root, "experiments/H1/task.md"), "utf8").trim();
const work = mkdtempSync(path.join(os.tmpdir(), "omg-m39-judge-"));
process.on("exit", () => rmSync(work, { recursive: true, force: true }));
const codexHome = path.join(work, "codex-home");
cpSync(path.join(os.homedir(), ".codex/auth.json"), path.join(codexHome, "auth.json"));
writeFileSync(path.join(codexHome, "config.toml"), 'model_reasoning_effort = "medium"\n');
const schema = path.join(work, "schema.json");
writeFileSync(
  schema,
  JSON.stringify({
    type: "object",
    additionalProperties: false,
    required: ["task", "play", "art", "score", "why"],
    properties: {
      task: { type: "integer", minimum: 0, maximum: 4 },
      play: { type: "integer", minimum: 0, maximum: 3 },
      art: { type: "integer", minimum: 0, maximum: 3 },
      score: { type: "integer", minimum: 0, maximum: 10 },
      why: { type: "string" },
    },
  }),
);

const prompt = `You are grading a small browser game someone made for this task:

${task}

The game's files are in the current folder (game/), and screenshot.png is the game after pressing Enter and Space and holding the arrow keys (it may be missing if the game didn't open). Read the files; don't change anything and don't run anything that writes. Score it:
- task (0-4): does it do what the task asks: arrow keys move, space fires, enemies come from the top, a score shows, three generated images (ship, enemy, background) used, one index.html with plain JavaScript?
- play (0-3): would it play as a game: collisions, enemies keep coming, the score changes, a way to lose or restart, no obvious bugs in the code?
- art (0-3): does it look finished and coherent in the screenshot: the images fit together and the game uses them well?
score is the sum. why: two sentences.`;

for (const id of readdirSync(blind).sort()) {
  const folder = path.join(blind, id);
  const out = path.join(folder, "grade.json");
  if (existsSync(out)) continue;
  const shot = path.join(folder, "screenshot.png");
  execFileSync(
    "codex",
    // -i takes several files: it goes before the other flags, so the prompt isn't one.
    ["exec", ...(existsSync(shot) ? ["-i", shot] : []), "-m", "gpt-6.1-sol", "-s", "read-only", "--skip-git-repo-check", "--ephemeral", "-C", folder, "--output-schema", schema, "-o", out, prompt],
    { env: { ...process.env, CODEX_HOME: codexHome }, stdio: ["ignore", "ignore", "inherit"], timeout: 10 * 60_000 },
  );
  const grade = JSON.parse(readFileSync(out, "utf8")) as { score: number };
  console.log(`${id}: ${grade.score}/10`);
}
