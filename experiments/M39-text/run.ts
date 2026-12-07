// M39 task 3: does the text Next gives Codex in a chat earn its place? One run of one condition (see RESULT.md):
//   A  everything as it is
//   B  without the ohmygame Skill
//   C  without the Skill, and the driver's instructions cut to their first sentence
// Each run works in a clone of this repository that differs only in that text, with its own HOME, engine home and
// CODEX_HOME, and sends H1's task to Codex in an OhMyGame chat. It answers every yes with "always", skips questions,
// then measures the game. Output goes to experiments/M39-text/raw/<condition><n>/ (not committed); the game and its
// last screenshot also go to raw/blind/<random id>/ for grading, with the id in the run's own blind-id.txt.
//
//   [M39_BASE=<snapshot of this repo>] node experiments/M39-text/run.ts A|B|C <n>
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { score } from "./probes.ts";

const [condition, replicate] = process.argv.slice(2);
if (!["A", "B", "C"].includes(condition ?? "") || !/^\d+$/.test(replicate ?? "")) {
  console.error("Usage: run.ts A|B|C <n>");
  process.exit(2);
}
const MAX_MS = 25 * 60_000;
const root = path.resolve(import.meta.dirname, "../..");
const raw = path.join(import.meta.dirname, "raw");
const out = path.join(raw, `${condition}${replicate}`);
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const work = mkdtempSync(path.join(os.tmpdir(), `omg-m39-${condition}${replicate}-`));

// The clone: free on APFS, and its own git status says what differs. M39_BASE: a snapshot every run clones, so
// changes made here meanwhile don't reach later runs.
const repo = path.join(work, "repo");
execFileSync("cp", ["-cR", process.env.M39_BASE ?? root, repo]);
if (condition !== "A") rmSync(path.join(repo, "skills/ohmygame"), { recursive: true });
if (condition === "C") {
  const file = path.join(repo, "packages/engine/src/chat/codex.ts");
  const text = readFileSync(file, "utf8");
  const cut = text.replace(/const INSTRUCTIONS =\n  "You are in a chat inside OhMyGame, working on the game in the current folder\.[^"]*";/, 'const INSTRUCTIONS =\n  "You are in a chat inside OhMyGame, working on the game in the current folder.";');
  if (cut === text) throw new Error("codex.ts's INSTRUCTIONS weren't found");
  writeFileSync(file, cut);
}
writeFileSync(path.join(out, "differs.txt"), execFileSync("git", ["-C", repo, "status", "--short", "--", "skills", "packages"], { encoding: "utf8" }));

const home = path.join(work, "user");
const codexHome = path.join(work, "codex-home");
const game = path.join(work, "game");
for (const folder of [home, codexHome, game]) mkdirSync(folder, { recursive: true });
cpSync(path.join(os.homedir(), ".codex/auth.json"), path.join(codexHome, "auth.json"));
writeFileSync(path.join(codexHome, "config.toml"), 'model = "gpt-6.2-sol"\nmodel_reasoning_effort = "medium"\n');
const bin = path.join(repo, "crates/omg/target/debug");
const env: NodeJS.ProcessEnv = {
  ...process.env,
  HOME: home,
  OMG_HOME: path.join(work, "omg-home"),
  OMG_ENGINE: path.join(repo, "packages/engine/src/main.ts"),
  OMG_NODE: process.execPath,
  OMG_NO_BROWSER: "1",
  OMG_KEYCHAIN: "file",
  OMG_LAN_ADDRESS: "127.0.0.1",
  CODEX_HOME: codexHome,
  PLAYWRIGHT_BROWSERS_PATH: path.join(os.homedir(), "Library/Caches/ms-playwright"),
  PATH: `${bin}:${process.env.PATH}`,
};
// However the run ends, its engine stops and the folder (with the copy of Codex's sign-in) goes.
process.on("exit", () => {
  try {
    execFileSync(path.join(bin, "omg"), ["stop", "--no-start"], { env, stdio: "ignore" });
  } catch {
    // Not running.
  }
  rmSync(work, { recursive: true, force: true });
});
const omg = (args: string[], timeout = 120_000) => JSON.parse(execFileSync(path.join(bin, "omg"), [...args, "--json"], { cwd: game, env, encoding: "utf8", timeout })).result;

omg(["init"]);
const task = readFileSync(path.join(root, "experiments/H1/task.md"), "utf8").trim();
const started = Date.now();
const sending = spawn(path.join(bin, "omg"), ["chat", "send", "--agent", "codex", task, "--json", "--wait", String(MAX_MS / 1000)], { cwd: game, env, stdio: ["ignore", "pipe", "pipe"] });
let sendOutput = "";
sending.stdout.on("data", (chunk) => (sendOutput += chunk));
sending.stderr.on("data", (chunk) => (sendOutput += chunk));
const sent = new Promise<number | null>((resolve) => sending.once("exit", resolve));

// The person: says "always" to every yes, skips questions, until the turn ends or time is up.
let timedOut = false;
let shown: { items: Record<string, any>[]; chat?: { status?: string } } = { items: [] };
const answered = new Set<string>();
for (;;) {
  const done = await Promise.race([sent.then(() => true), new Promise<false>((resolve) => setTimeout(() => resolve(false), 3000))]);
  try {
    shown = omg(["chat", "show"]).data;
  } catch {
    // Not there yet.
  }
  for (const item of shown.items ?? []) {
    if (answered.has(item.id)) continue;
    const answer = item.kind === "confirm" && !item.answer ? [item.always ? "always" : "yes"] : item.kind === "questions" && !item.answers && !item.skipped ? ["--skip"] : undefined;
    if (!answer) continue;
    try {
      execFileSync(path.join(bin, "omg"), ["chat", "answer", item.id, ...answer], { cwd: game, env, stdio: "ignore" });
      answered.add(item.id);
    } catch {
      // Answered or gone meanwhile: the next look says.
    }
  }
  // The send hands back a job id if its wait ends first: the turn is over when the chat says so.
  if (done && shown.chat?.status !== "working" && shown.chat?.status !== "waiting") break;
  if (Date.now() - started > MAX_MS) {
    timedOut = true;
    sending.kill();
    execFileSync(path.join(bin, "omg"), ["chat", "stop"], { cwd: game, env, stdio: "ignore" });
    await sent;
    break;
  }
}
const seconds = Math.round((Date.now() - started) / 1000);
shown = omg(["chat", "show"]).data;
writeFileSync(path.join(out, "chat.json"), `${JSON.stringify(shown, null, 2)}\n`);
writeFileSync(path.join(out, "send.txt"), sendOutput);

// What the engine did: every call is a job.
const jobs: { entry: string; status: string }[] = omg(["jobs", "--limit", "200"]).data.jobs;
type Played = { errors: string[]; failedRequests: string[]; shot: Buffer } | { failed: string };
const play = (steps: string[]): Played => {
  try {
    const data = omg(["play", "--settle", "1500", ...steps.flatMap((step) => ["--step", step])], 120_000).data;
    return { errors: data.errors as string[], failedRequests: data.failedRequests as string[], shot: readFileSync(data.screenshots.at(-1)) };
  } catch (cause) {
    return { failed: cause instanceof Error ? (cause.message.split("\n")[0] ?? "") : String(cause) };
  }
};
const html = path.join(game, "index.html");
const still = existsSync(html) ? play(["wait 1500"]) : undefined;
const pressed = existsSync(html) ? play(["press Enter", "press Space", "hold ArrowLeft 600", "hold Space+ArrowRight 600", "wait 300"]) : undefined;
execFileSync(path.join(bin, "omg"), ["stop", "--no-start"], { env, stdio: "ignore" });

const files = (readdirSync(game, { recursive: true }) as string[]).filter((file) => !file.startsWith(".ohmygame") && !file.startsWith("node_modules"));
const code = files.filter((file) => /\.(html|js|css)$/.test(file)).map((file) => readFileSync(path.join(game, file), "utf8")).join("\n");
const generations = jobs.filter((job) => /^(gen_|codex_image)/.test(job.entry) && job.status === "succeeded").length;
const media = existsSync(path.join(game, ".ohmygame/media")) ? (readdirSync(path.join(game, ".ohmygame/media"), { recursive: true }) as string[]).filter((file) => /\.(png|jpe?g|webp)$/i.test(file)) : [];
const images = files.filter((file) => /\.(png|jpe?g|webp)$/i.test(file));
const referenced = [...code.matchAll(/["'`]([^"'`\s]+\.(?:png|jpe?g|webp))["'`]/g)].map((match) => match[1]!);
const missing = referenced.filter((file) => !existsSync(path.join(game, file)));
const usedGenerated = [...media, ...images].filter((file) => code.includes(path.basename(file)));
const items = shown.items ?? [];
const steps = items.filter((item) => item.kind === "tool").map((item) => `${item.step?.action ?? "?"}: ${String(item.title).slice(0, 160)}`);
const usage = items.filter((item) => item.kind === "usage").map((item) => item.usage);
const played = !!pressed && !("failed" in pressed);
const probes = score({
  indexHtml: existsSync(html),
  noPageErrors: played && pressed.errors.length === 0,
  noFailedLoads: played && pressed.failedRequests.length === 0,
  reactsToKeys: !!still && played && "shot" in still && !still.shot.equals(pressed.shot),
  generations,
  media,
  files,
  referenced,
  missing,
  usedGenerated: new Set(usedGenerated.map((file) => path.basename(file))).size,
  steps,
  playJobs: jobs.some((job) => job.entry === "play"),
});
const result = {
  condition,
  replicate: Number(replicate),
  seconds,
  timedOut,
  probeScore: Object.values(probes).filter(Boolean).length,
  probes,
  engineCalls: Object.fromEntries([...new Set(jobs.map((job) => `${job.entry}:${job.status}`))].map((key) => [key, jobs.filter((job) => `${job.entry}:${job.status}` === key).length])),
  usage,
  steps,
  readSkill: steps.some((step) => /SKILL\.md/.test(step)),
  play: { still: still && ("failed" in still ? still : { errors: still.errors, failedRequests: still.failedRequests }), pressed: pressed && ("failed" in pressed ? pressed : { errors: pressed.errors, failedRequests: pressed.failedRequests }) },
  game: { files, referenced, missing, media },
};
writeFileSync(path.join(out, "result.json"), `${JSON.stringify(result, null, 2)}\n`);

// For the blind grading: the game's own files and the last screenshot, under a random id. Which run it was is kept
// in this run's own folder, read only after grading.
const id = randomBytes(4).toString("hex");
const blind = path.join(raw, "blind", id);
cpSync(game, path.join(blind, "game"), { recursive: true, filter: (source) => !/[/\\](\.ohmygame|node_modules|ohmygame\.json)$/.test(source) });
if (pressed && "shot" in pressed) writeFileSync(path.join(blind, "screenshot.png"), pressed.shot);
writeFileSync(path.join(out, "blind-id.txt"), `${id}\n`);

rmSync(work, { recursive: true, force: true });
console.log(`${condition}${replicate}: probes ${result.probeScore}/8 in ${seconds}s${timedOut ? " (timed out)" : ""}`);
