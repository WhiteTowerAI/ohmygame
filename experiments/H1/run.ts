// H1: can an agent make a game through OhMyGame Next? Runs one arm of the
// experiment in its own folder and engine home, then measures it.
//
//   node experiments/H1/run.ts <arm>
//
// Arms: claude-bare (Claude Code, omg on PATH, no Skill), claude-skill (plus the
// Skill), codex-mcp (Codex, omg mcp plus the Skill). With OMG_LEGACY_ROOT the OhMyGame app generates (M1–M7);
// without it Next does (M8): Codex Image, with a temp CODEX_HOME holding only a copy of auth.json.
// Output goes to experiments/H1/raw/<time>-<arm>/ (not committed).
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, cpSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const arm = process.argv[2] ?? "";
const arms = ["claude-bare", "claude-skill", "codex-mcp"];
if (!arms.includes(arm)) {
  console.error(`Usage: run.ts ${arms.join("|")}`);
  process.exit(2);
}
const legacyRoot = process.env.OMG_LEGACY_ROOT;

const root = path.resolve(import.meta.dirname, "../..");
execFileSync("cargo", ["build", "-q", "--release", "--manifest-path", path.join(root, "crates/omg/Cargo.toml")], { stdio: "inherit" });
const bin = path.join(root, "crates/omg/target/release");
const omg = path.join(bin, "omg");
const run = path.join(import.meta.dirname, "raw", `${new Date().toISOString().replace(/[:.]/g, "-")}-${arm}`);
// The agent works outside any git repository, so it can't wander into this one.
const work = mkdtempSync(path.join(os.tmpdir(), `omg-h1-${arm}-`));
const game = path.join(work, "game");
const home = path.join(work, "omg-home");
mkdirSync(run, { recursive: true });
mkdirSync(game, { recursive: true });
mkdirSync(home, { recursive: true });
// The engine's Codex (Codex Image): its own home, so pictures and records don't land in this person's.
const codexHome = path.join(work, "codex-home");
mkdirSync(codexHome);
copyFileSync(path.join(os.homedir(), ".codex/auth.json"), path.join(codexHome, "auth.json"));
const task = readFileSync(path.join(import.meta.dirname, "task.md"), "utf8").trim();
const env: Record<string, string | undefined> = { ...process.env, OMG_HOME: home, OMG_NODE: process.execPath, PATH: `${bin}:${process.env.PATH}` };
// Claude doesn't read CODEX_HOME, so the engine it starts gets it; Codex keeps its own and passes this one to omg mcp.
if (arm !== "codex-mcp") env.CODEX_HOME = codexHome;
const skill = path.join(root, "skills/ohmygame");

let command: string[];
if (arm === "codex-mcp") {
  cpSync(skill, path.join(game, ".agents/skills/ohmygame"), { recursive: true });
  command = [
    "codex", "exec", "--json", "--skip-git-repo-check", "-s", "workspace-write",
    "-c", `mcp_servers.ohmygame.command=${JSON.stringify(omg)}`,
    "-c", 'mcp_servers.ohmygame.args=["mcp"]',
    "-c", 'mcp_servers.ohmygame.default_tools_approval_mode="approve"',
    "-c", `mcp_servers.ohmygame.env={OMG_HOME=${JSON.stringify(home)},${legacyRoot ? `OMG_LEGACY_ROOT=${JSON.stringify(legacyRoot)},` : ""}CODEX_HOME=${JSON.stringify(codexHome)},OMG_NODE=${JSON.stringify(process.execPath)}}`,
    "-c", "mcp_servers.ohmygame.tool_timeout_sec=120",
    task,
  ];
} else {
  if (arm === "claude-skill") cpSync(skill, path.join(game, ".claude/skills/ohmygame"), { recursive: true });
  const allowed = ["Bash(omg:*)", "Bash(ls:*)", "Bash(mkdir:*)", "Bash(cp:*)", "Bash(mv:*)", "Bash(file:*)", "Read", "Write", "Edit", "Glob", "Grep", "Skill"];
  command = ["claude", "-p", task, "--output-format", "stream-json", "--verbose", "--strict-mcp-config", "--max-turns", "80", "--allowedTools", ...allowed];
}

const started = Date.now();
const log = createWriteStream(path.join(run, "transcript.jsonl"));
const child = spawn(command[0]!, command.slice(1), { cwd: game, env, stdio: ["ignore", "pipe", "pipe"] });
child.stdout.pipe(log);
child.stderr.pipe(createWriteStream(path.join(run, "stderr.log")));
const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
const seconds = Math.round((Date.now() - started) / 1000);

// What the engine did: every call is a job.
let jobs: { entry: string; status: string }[] = [];
try {
  jobs = JSON.parse(execFileSync(omg, ["jobs", "--limit", "200", "--json", "--no-start"], { env, encoding: "utf8" })).result.data.jobs;
} catch {
  // The engine already stopped.
}
// The same check for every game afterwards: does it load, run and react, without errors?
let finalCheck: Record<string, unknown> = {};
if (existsSync(path.join(game, "index.html"))) {
  const steps = ["press Enter", "press Space", "hold ArrowLeft 600", "hold Space+ArrowRight 600", "wait 1500"];
  try {
    const report = JSON.parse(execFileSync(omg, ["play", "--json", "--settle", "1500", ...steps.flatMap((step) => ["--step", step])], { cwd: game, env, encoding: "utf8" }));
    const data = report.result?.data ?? {};
    finalCheck = { errors: data.errors, failedRequests: data.failedRequests, console: data.console, state: data.state, stoppedAt: data.stoppedAt };
    cpSync(data.screenshots.at(-1), path.join(run, "final.png"));
  } catch (cause) {
    finalCheck = { failed: cause instanceof Error ? cause.message.split("\n")[0] : String(cause) };
  }
}
execFileSync(omg, ["stop", "--no-start"], { env: { ...env, CODEX_HOME: codexHome }, stdio: "ignore" });

const events = readFileSync(path.join(run, "transcript.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => {
  try {
    return JSON.parse(line) as Record<string, any>;
  } catch {
    return {};
  }
});
const agent = arm === "codex-mcp" ? codexStats(events) : claudeStats(events);
const html = path.join(game, "index.html");
const page = existsSync(html) ? readFileSync(html, "utf8") : "";
// The app put generations in media/generated; Next puts each model's in media/<who>.
const generated = listFiles(path.join(game, ".ohmygame/media"), true);
const referenced = [...page.matchAll(/["'`]([^"'`]+\.(?:png|jpe?g|webp))["'`]/g)].map((match) => match[1]!);
const missing = referenced.filter((file) => !existsSync(path.join(game, file)));
const result = {
  arm,
  exitCode: code,
  seconds,
  agent,
  engineCalls: countBy(jobs.map((job) => `${job.entry}:${job.status}`)),
  generations: jobs.filter((job) => /^(legacy_generate|gen_|codex_image)/.test(job.entry)).length,
  generatedBy: legacyRoot ? "the OhMyGame app" : "Next",
  // Listed before the final check, so these are the agent's own.
  playtests: jobs.filter((job) => job.entry === "play").length,
  hook: page.includes("__OHMYGAME_PLAYTEST__") || listFiles(game).some((file) => file.endsWith(".js") && readFileSync(path.join(game, file), "utf8").includes("__OHMYGAME_PLAYTEST__")),
  finalCheck,
  game: { indexHtml: !!page, generated, referenced, missing },
};
writeFileSync(path.join(run, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
// Keep the game (not the engine home: it may hold copied settings).
cpSync(game, path.join(run, "game"), { recursive: true });
rmSync(work, { recursive: true, force: true });
// Claude Code keeps a folder per working directory in ~/.claude/projects; the one for this run's folder goes too.
const claudeProjects = path.join(os.homedir(), ".claude", "projects");
for (const name of existsSync(claudeProjects) ? readdirSync(claudeProjects) : [])
  if (name.includes(path.basename(work))) rmSync(path.join(claudeProjects, name), { recursive: true, force: true });
console.log(JSON.stringify(result, null, 2));

function claudeStats(events: Record<string, any>[]) {
  const final = events.findLast((event) => event.type === "result") ?? {};
  const init = events.find((event) => event.type === "system" && event.subtype === "init") ?? {};
  const tools = events.flatMap((event) => (event.type === "assistant" ? event.message?.content ?? [] : [])).filter((part: any) => part.type === "tool_use");
  const commands = tools.filter((tool: any) => tool.name === "Bash").map((tool: any) => String(tool.input?.command ?? ""));
  return {
    model: init.model,
    costUsd: final.total_cost_usd,
    turns: final.num_turns,
    isError: final.is_error,
    toolCalls: countBy(tools.map((tool: any) => tool.name)),
    omgCommands: commands.filter((line) => /(^|\s|&&|;)omg\s/.test(line)),
    skillUsed: tools.some((tool: any) => tool.name === "Skill"),
  };
}

function codexStats(events: Record<string, any>[]) {
  const items = events.filter((event) => event.type === "item.completed").map((event) => event.item ?? {});
  const usage = events.filter((event) => event.type === "turn.completed").map((event) => event.usage ?? {});
  return {
    tokens: usage.reduce((sum, item) => ({ input: sum.input + (item.input_tokens ?? 0), cached: sum.cached + (item.cached_input_tokens ?? 0), output: sum.output + (item.output_tokens ?? 0) }), { input: 0, cached: 0, output: 0 }),
    items: countBy(items.map((item) => item.type ?? item.item_type ?? "unknown")),
    mcpCalls: items.filter((item) => (item.type ?? item.item_type) === "mcp_tool_call").map((item) => `${item.tool}:${item.status}`),
    commands: items.filter((item) => (item.type ?? item.item_type) === "command_execution").map((item) => String(item.command ?? "")),
  };
}

function countBy(values: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

function listFiles(folder: string, deep = false): string[] {
  if (!existsSync(folder)) return [];
  return deep ? (readdirSync(folder, { recursive: true }) as string[]).filter((file) => /\.(png|jpe?g|webp|glb|mp3|wav|mp4)$/i.test(file)).sort() : readdirSync(folder).sort();
}
