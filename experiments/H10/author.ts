// H10: can Claude Code write a working plugin from the plugin docs alone? It works in a temp folder with
// PLUGINS.md (docs/plugins.zh-CN.md) and an empty game, then this checks the plugin independently.
//   node experiments/H10/author.ts <out-folder>
import { cpSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const out = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), "omg-h10-out"));
const omg = path.join(root, "crates/omg/target/debug/omg");
const work = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-h10-")));
const home = path.join(work, ".omg-home");
const env = { ...process.env, OMG_HOME: home, OMG_NODE: process.execPath, OMG_KEYCHAIN: "file", OMG_LAN_ADDRESS: "127.0.0.1", PATH: `${path.dirname(omg)}:${process.env.PATH}` };
mkdirSync(out, { recursive: true });
cpSync(path.join(root, "docs/plugins.zh-CN.md"), path.join(work, "PLUGINS.md"));
execFileSync(omg, ["new", "game"], { cwd: work, env });
const task = readFileSync(path.join(import.meta.dirname, "task.md"), "utf8").trim();
const allowed = ["Bash(omg:*)", "Bash(cd game && omg:*)", "Bash(ls:*)", "Bash(mkdir:*)", "Bash(cat:*)", "Bash(node --check:*)", "Read", "Write", "Edit", "Glob", "Grep"];

const started = Date.now();
const child = spawn("claude", ["-p", task, "--output-format", "stream-json", "--verbose", "--strict-mcp-config", "--max-turns", "60", "--allowedTools", ...allowed], { cwd: work, env, stdio: ["ignore", "pipe", "pipe"] });
child.stdout.pipe(createWriteStream(path.join(out, "transcript.jsonl")));
child.stderr.pipe(createWriteStream(path.join(out, "stderr.log")));
const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
const seconds = Math.round((Date.now() - started) / 1000);

const run = (args: string[], cwd = work) => {
  try {
    return { ok: true, text: execFileSync(omg, args, { cwd, env, encoding: "utf8" }).trim() };
  } catch (cause) {
    const error = cause as { stdout?: string; stderr?: string };
    return { ok: false, text: `${error.stdout ?? ""}${error.stderr ?? ""}`.trim() };
  }
};
// Installed fresh by this script, so what the agent left installed doesn't count.
const check = {
  install: run(["plugin", "add", "./palette", "--yes"]),
  list: run(["plugin", "list", "--json"]),
  make: run(["palette", "make", "#e07a5f"], path.join(work, "game")),
  file: existsSync(path.join(work, "game/palettes/e07a5f.json")) ? readFileSync(path.join(work, "game/palettes/e07a5f.json"), "utf8") : undefined,
  ui: run(["plugin", "ui", "palette", "--json"]),
};
const events = readFileSync(path.join(out, "transcript.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>);
const final = events.findLast((event) => event.type === "result") ?? {};
const tools = events.flatMap((event) => (event.type === "assistant" ? event.message.content.filter((part: any) => part.type === "tool_use").map((part: any) => part.name === "Bash" ? `Bash ${part.input.command.split(" ").slice(0, 3).join(" ")}` : part.name) : []));
cpSync(path.join(work, "palette"), path.join(out, "palette"), { recursive: true });
const html = check.ui.ok ? (JSON.parse(check.ui.text).result.data.html as string) : "";
writeFileSync(path.join(out, "panel.html"), html);
const result = { exitCode: code, seconds, turns: final.num_turns, costUsd: final.total_cost_usd, tools, check: { ...check, ui: check.ui.ok ? `${html.length} characters` : check.ui.text } };
writeFileSync(path.join(out, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify(result, null, 2));
run(["stop", "--no-start"]);
rmSync(work, { recursive: true, force: true });
// Claude Code keeps a transcript per folder; this one was ours alone.
const slug = work.replace(/[^A-Za-z0-9]/g, "-");
rmSync(path.join(os.homedir(), ".claude/projects", slug), { recursive: true, force: true });
console.log(`removed ${work} and ~/.claude/projects/${slug}`);
