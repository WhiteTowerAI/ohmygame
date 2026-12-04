// H9 task 6: the H1 task (task.md) done through a chat, as the web's chat panel does it, to compare with H1's
// command-line runs. Runs one agent in its own folder, engine home and Codex home, in the system temp dir:
//
//   [OMG_LEGACY_ROOT=<OhMyGame checkout>] node experiments/H9/compare.ts claude|codex
//
// With OMG_LEGACY_ROOT the OhMyGame app generates; without it Next does (M8).
//
// It plays the person: sends the task with `omg chat send`, and answers every question as it shows up, "always"
// when offered, else "yes". Then it measures the run as experiments/H1/run.ts does, adds what the chat asked,
// screenshots the project page with the chat, and deletes the temp folders and the agents' records of the run.
// Output goes to experiments/H9/raw/<time>-<agent>/ (not committed). Uses both CLIs' own sign-ins; Codex gets a
// temp CODEX_HOME holding only a copy of auth.json, deleted afterwards.
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { launchBrowser } from "../../packages/engine/src/index.ts";

const agent = process.argv[2] ?? "";
if (agent !== "claude" && agent !== "codex") {
  console.error("Usage: compare.ts claude|codex");
  process.exit(2);
}
const LIMIT_MS = 20 * 60_000;

const root = path.resolve(import.meta.dirname, "../..");
execFileSync("cargo", ["build", "-q", "--release", "--manifest-path", path.join(root, "crates/omg/Cargo.toml")], { stdio: "inherit" });
const bin = path.join(root, "crates/omg/target/release");
const omgPath = path.join(bin, "omg");
const run = path.join(import.meta.dirname, "raw", `${new Date().toISOString().replace(/[:.]/g, "-")}-${agent}`);
const work = mkdtempSync(path.join(os.tmpdir(), `omg-h9-${agent}-`));
const home = path.join(work, "omg-home");
const codexHome = path.join(work, "codex-home");
const game = path.join(work, "game");
mkdirSync(run, { recursive: true });
mkdirSync(home);
mkdirSync(codexHome);
copyFileSync(path.join(os.homedir(), ".codex/auth.json"), path.join(codexHome, "auth.json"));
const env = {
  ...process.env,
  OMG_HOME: home,
  OMG_NODE: process.execPath,
  OMG_NO_BROWSER: "1",
  OMG_KEYCHAIN: "file",
  OMG_LAN_ADDRESS: "127.0.0.1",
  CODEX_HOME: codexHome,
  PATH: `${bin}:${process.env.PATH}`,
};
const omg = (args: string[], cwd = game) => execFileSync(omgPath, args, { cwd, env, encoding: "utf8" });
const json = (args: string[], cwd = game) => JSON.parse(omg([...args, "--json"], cwd)).result.data;
const task = readFileSync(path.join(root, "experiments/H1/task.md"), "utf8").trim();

let result: Record<string, unknown> = {};
let claudeSession: string | undefined;
try {
  omg(["new", "game"], work);
  // The Skill, as `omg setup <agent> --project` puts it (without touching Codex's config: the chat passes `omg mcp`).
  const skills = path.join(game, agent === "claude" ? ".claude/skills/ohmygame" : ".agents/skills/ohmygame");
  mkdirSync(skills, { recursive: true });
  copyFileSync(path.join(root, "skills/ohmygame/SKILL.md"), path.join(skills, "SKILL.md"));

  const chat = json(["chat", "start", "--agent", agent]).id as string;
  const started = Date.now();
  const sending = spawn(omgPath, ["chat", "send", "--chat", chat, "--wait", "0", task], { cwd: game, env, stdio: "ignore" });
  await new Promise((resolve) => sending.once("exit", resolve));

  // The person: answers each question once it shows up; notes how long the agent waited on them.
  const questions: { title: string; answer: string; waitedMs: number }[] = [];
  const asked = new Map<string, number>();
  let items: Record<string, any>[] = [];
  let status = "working";
  let sawWork = false;
  while (Date.now() - started < LIMIT_MS) {
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const shown = json(["chat", "show", "--chat", chat]);
    items = shown.items;
    status = shown.chat.status;
    sawWork ||= status !== "idle";
    for (const item of items) {
      if (item.kind !== "confirm" || item.answer) continue;
      if (!asked.has(item.id)) asked.set(item.id, Date.now());
      const answer = item.always ? "always" : "yes";
      try {
        omg(["chat", "answer", "--chat", chat, item.id, answer]);
        questions.push({ title: item.title, answer, waitedMs: Date.now() - asked.get(item.id)! });
      } catch (cause) {
        console.error(`could not answer ${item.title}: ${cause instanceof Error ? cause.message.split("\n")[0] : cause}`);
      }
    }
    if (sawWork && status === "idle") break;
  }
  const seconds = Math.round((Date.now() - started) / 1000);
  writeFileSync(path.join(run, "chat.json"), `${JSON.stringify(items, null, 2)}\n`);

  // The same check as H1 for every game afterwards.
  let finalCheck: Record<string, unknown> = {};
  const steps = ["press Enter", "press Space", "hold ArrowLeft 600", "hold Space+ArrowRight 600", "wait 1500"];
  try {
    const data = json(["play", "--settle", "1500", ...steps.flatMap((step) => ["--step", step])]);
    finalCheck = { errors: data.errors, failedRequests: data.failedRequests, state: data.state };
    cpSync(data.screenshots.at(-1), path.join(run, "final.png"));
  } catch (cause) {
    finalCheck = { failed: cause instanceof Error ? cause.message.split("\n")[0] : String(cause) };
  }
  await screenshot(path.join(run, "chat.png"));

  const tools = items.filter((item) => item.kind === "tool");
  const sources = listFiles(game).filter((file) => /\.(?:html|js)$/.test(file)).map((file) => readFileSync(path.join(game, file), "utf8")).join("\n");
  const referenced = [...sources.matchAll(/["'`]([^"'`\s]+\.(?:png|jpe?g|webp))["'`]/g)].map((match) => match[1]!);
  // Later meta lines win; the agent's session comes in one of them.
  for (const line of readFileSync(path.join(game, ".ohmygame/chats", `${chat}.jsonl`), "utf8").split("\n"))
    if (line.startsWith('{"meta"')) claudeSession = JSON.parse(line).meta.session ?? claudeSession;
  const titles = tools.map((item) => String(item.title));
  result = {
    agent,
    seconds,
    status,
    usage: agent === "claude" ? claudeUsage() : codexUsage(),
    toolSteps: tools.length,
    failedSteps: tools.filter((item) => item.status === "failed").map((item) => item.title),
    questions,
    replies: items.filter((item) => item.kind === "agent").length,
    lastReply: items.findLast((item) => item.kind === "agent")?.text?.slice(0, 600),
    errors: items.filter((item) => item.kind === "note").map((item) => item.text),
    // From the chat's steps: the engine's job list fills up with this script's own `chat show` calls.
    steps: countBy(titles.map((title) => title.replace(/^(Ran omg \S+(?: \S+)?|Ran|Used OhMyGame: \w+|\w+).*$/, "$1"))),
    generated: existsSync(path.join(game, ".ohmygame/media")) ? (readdirSync(path.join(game, ".ohmygame/media"), { recursive: true }) as string[]).filter((file) => /\.(png|jpe?g|webp)$/i.test(file)).length : 0,
    playtests: titles.filter((title) => /^Ran omg play|^Used OhMyGame: play/.test(title)).length,
    hook: sources.includes("__OHMYGAME_PLAYTEST__"),
    finalCheck,
    game: { referenced, missing: referenced.filter((file) => !existsSync(path.join(game, file))), files: listFiles(game) },
  };
  writeFileSync(path.join(run, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
  cpSync(game, path.join(run, "game"), { recursive: true, filter: (source) => !source.includes(`${path.sep}.ohmygame${path.sep}chats`) });
} finally {
  try {
    omg(["stop", "--no-start"], work);
  } catch {
    // Not running.
  }
  rmSync(work, { recursive: true, force: true });
  // Claude Code keeps a folder per working directory in ~/.claude/projects; this run's goes too.
  const claudeProjects = path.join(os.homedir(), ".claude", "projects");
  for (const name of existsSync(claudeProjects) ? readdirSync(claudeProjects) : [])
    if (name.includes(path.basename(work))) rmSync(path.join(claudeProjects, name), { recursive: true, force: true });
}
console.log(JSON.stringify(result, null, 2));

/** Claude Code's tokens for the run, from its own session record (it has no cost in our stream). */
function claudeUsage() {
  const claudeProjects = path.join(os.homedir(), ".claude", "projects");
  const folder = readdirSync(claudeProjects).find((name) => name.includes(path.basename(work)));
  const file = folder && claudeSession ? path.join(claudeProjects, folder, `${claudeSession}.jsonl`) : "";
  const total = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, messages: 0, model: "" };
  if (!file || !existsSync(file)) return total;
  const seen = new Set<string>();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    const entry = JSON.parse(line);
    const message = entry.message;
    if (entry.type !== "assistant" || !message?.usage || seen.has(message.id)) continue;
    seen.add(message.id);
    total.messages++;
    total.model ||= message.model;
    total.input += message.usage.input_tokens ?? 0;
    total.cacheRead += message.usage.cache_read_input_tokens ?? 0;
    total.cacheWrite += message.usage.cache_creation_input_tokens ?? 0;
    total.output += message.usage.output_tokens ?? 0;
  }
  return total;
}

/** Codex's tokens for the run, from the last token count in its thread's record. */
function codexUsage() {
  const files: string[] = [];
  const walk = (folder: string) => {
    for (const name of existsSync(folder) ? readdirSync(folder) : []) {
      const file = path.join(folder, name);
      if (statSync(file).isDirectory()) walk(file);
      else if (name.endsWith(".jsonl")) files.push(file);
    }
  };
  walk(path.join(codexHome, "sessions"));
  let usage: Record<string, unknown> = {};
  let model = "";
  for (const file of files)
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line) continue;
      const entry = JSON.parse(line);
      if (entry.payload?.type === "token_count" && entry.payload.info?.total_token_usage) usage = entry.payload.info.total_token_usage;
      if (entry.type === "turn_context" && entry.payload?.model) model = entry.payload.model;
    }
  return { model, ...usage };
}

/** The project page with the chat, as the person would see it at the end. */
async function screenshot(file: string): Promise<void> {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
    await page.goto(json(["open", "--no-browser"]).url);
    await page.waitForURL((url) => url.pathname !== "/login");
    await page.goto(new URL("/p/game", page.url()).href);
    await page.waitForSelector("header");
    await page.waitForTimeout(2_000);
    await page.screenshot({ path: file });
  } catch (cause) {
    console.error(`no screenshot: ${cause instanceof Error ? cause.message : cause}`);
  } finally {
    await browser.close();
  }
}

function countBy(values: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

function listFiles(folder: string): string[] {
  return existsSync(folder) ? readdirSync(folder).sort() : [];
}
