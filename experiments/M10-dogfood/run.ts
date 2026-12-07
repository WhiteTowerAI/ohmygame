// M10 task 1: one person's way through Next, in the web UI only, with a real agent. The script is the person: it
// clicks what they would click, answers the agent's questions ("Always allow" when offered), and when the web
// can't do something it falls back to `omg` and notes that as a detour. Every step is timed and screenshotted.
//
//   node experiments/M10-dogfood/run.ts claude-phaser | codex-godot
//
// Everything lives in the system temp dir: the engine's home, the game, Codex's home (a copy of auth.json only)
// and, for Godot, a HOME of its own (a `godot` on the PATH that sets it), so nothing touches this person's data.
// Afterwards it stops the engine and deletes the folder and Claude Code's record of the run. Output (timeline,
// screenshots, the chat, the game) goes to experiments/M10-dogfood/raw/<time>-<run>/ (not committed).
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { launchBrowser } from "../../packages/engine/src/index.ts";

const RUNS = {
  "claude-phaser": {
    agent: "Claude Code",
    template: "Phaser",
    task: "做一个横版跳跃小游戏：玩家左右移动、空格跳，收集金币、躲开来回走的敌人，显示分数，碰到敌人能重新开始。角色、金币、敌人和背景的图用 OhMyGame 生成。做完试玩一下。",
  },
  "codex-godot": {
    agent: "Codex",
    template: "Godot 2D",
    task: "Make this a small Godot game: a ship at the bottom moves left and right and dodges asteroids falling from the top; the score goes up over time; when hit, show Game over and restart with R. Generate a ship and an asteroid sprite with OhMyGame and use them. Check that it runs.",
  },
} as const;
const name = process.argv[2] as keyof typeof RUNS;
const run = RUNS[name];
if (!run) {
  console.error(`Usage: run.ts ${Object.keys(RUNS).join(" | ")}`);
  process.exit(2);
}
const LIMIT_MS = 25 * 60_000;
const root = path.resolve(import.meta.dirname, "../..");
execFileSync("cargo", ["build", "-q", "--release", "--manifest-path", path.join(root, "crates/omg/Cargo.toml")], { stdio: "inherit" });
const bin = path.join(root, "crates/omg/target/release");
const out = path.join(import.meta.dirname, "raw", `${new Date().toISOString().replace(/[:.]/g, "-")}-${name}`);
const work = mkdtempSync(path.join(os.tmpdir(), `omg-dogfood-${name}-`));
const tools = path.join(work, "bin");
mkdirSync(out, { recursive: true });
mkdirSync(path.join(work, "codex-home"), { recursive: true });
mkdirSync(path.join(work, "godot-user"), { recursive: true });
mkdirSync(tools);
copyFileSync(path.join(os.homedir(), ".codex/auth.json"), path.join(work, "codex-home/auth.json"));
// Godot with a HOME of its own: its settings and caches stay in the temp folder. Only this person's HOME is
// replaced; the plugin sets its own HOME for the export templates and that one stays.
writeFileSync(
  path.join(tools, "godot"),
  `#!/bin/sh\n[ "$HOME" = ${JSON.stringify(os.homedir())} ] && export HOME=${JSON.stringify(path.join(work, "godot-user"))}\nexec /Applications/Godot.app/Contents/MacOS/Godot "$@"\n`,
  { mode: 0o755 },
);
const env = {
  ...process.env,
  OMG_HOME: path.join(work, "omg-home"),
  OMG_NODE: process.execPath,
  OMG_NO_BROWSER: "1",
  OMG_KEYCHAIN: "file",
  OMG_LAN_ADDRESS: "127.0.0.1",
  CODEX_HOME: path.join(work, "codex-home"),
  PATH: `${bin}:${tools}:${process.env.PATH}`,
};
const omg = (args: string[], cwd = work) => execFileSync(path.join(bin, "omg"), args, { cwd, env, encoding: "utf8" }).trim();
const game = path.join(work, "game");

const started = Date.now();
const timeline: { at: number; step: string; note?: string; shot?: string }[] = [];
let shots = 0;
const browser = await launchBrowser();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
const pageErrors: string[] = [];
page.on("pageerror", (error) => pageErrors.push(error.message));
/** One thing the person did or saw, with what the page looked like. */
const note = async (step: string, detail?: string) => {
  const shot = `${String(++shots).padStart(2, "0")}.png`;
  await page.screenshot({ path: path.join(out, shot) }).catch(() => {});
  timeline.push({ at: Math.round((Date.now() - started) / 1000), step, ...(detail ? { note: detail } : {}), shot });
  console.log(`${Math.round((Date.now() - started) / 1000)}s  ${step}${detail ? ` — ${detail}` : ""}`);
};
const visibleText = (selector: string) => page.locator(selector).allInnerTexts().then((texts) => texts.join("\n").trim(), () => "");

try {
  await page.goto(JSON.parse(omg(["open", "--no-browser", "--json"])).result.data.url);
  await page.waitForURL((url) => url.pathname !== "/login");
  await note("Opened Next in the browser");

  if (name === "codex-godot") {
    await page.click(".sidebar a[href='/plugins']");
    await page.click("button:has-text('Add plugin')");
    await page.fill(".ui-dialog input", path.join(root, "plugins/godot"));
    await page.click(".ui-dialog button:has-text('Continue')");
    await page.waitForSelector(".ui-dialog button:has-text('Install')");
    await note("Add plugin: the Godot plugin's preview");
    await page.click(".ui-dialog button:has-text('Install')");
    await page.waitForURL(/\/plugins\/godot$/);
    await note("Installed the Godot plugin");
    await page.click(".sidebar a[href='/']");
  }

  await page.click("text=New project");
  await page.fill(".ui-dialog input", game);
  await page.click(".ui-dialog button:has-text('Canvas 2D')");
  await page.click(`[role=option]:has-text('${run.template}')`);
  await note(`New project from ${run.template}`);
  await page.click(".ui-dialog button:has-text('Create')");
  await page.waitForURL(/\/p\/game$/);
  await page.waitForTimeout(3000);
  await note("The new project's page", await visibleText(".dock-panel"));

  const field = "textarea[aria-label=Message]";
  await page.click("button[aria-label=Model]");
  await page.click(`[role=menuitemradio]:has-text('${run.agent}')`).catch(async () => note(`No ${run.agent} in the agent menu`));
  await page.keyboard.press("Escape");
  await page.fill(field, run.task);
  await note(`Typed the task for ${run.agent}`);
  await page.press(field, "Enter");

  // The person waits, answers questions, and looks in now and then.
  let lastLook = Date.now();
  let sawWork = false;
  while (Date.now() - started < LIMIT_MS) {
    await page.waitForTimeout(3000);
    const card = page.locator(".approval-card");
    if (await card.count()) {
      const asked = (await card.innerText()).replace(/\s+/g, " ").slice(0, 300);
      const always = card.locator("button:has-text('Always allow')");
      await note("The agent asks", asked);
      await ((await always.count()) ? always.click() : card.locator("button:has-text('Allow')").click());
      continue;
    }
    const working = (await page.locator("button[aria-label=Stop]").count()) > 0;
    sawWork ||= working;
    if (sawWork && !working) break;
    if (Date.now() - lastLook > 90_000) {
      lastLook = Date.now();
      await note("Still working", (await visibleText(".agent-body")).split("\n").slice(-3).join(" / "));
    }
  }
  await note(sawWork ? "The agent finished" : "The agent never started", (await visibleText(".agent-body")).split("\n").slice(-12).join("\n"));

  // What the person does next: look at the game, playtest it.
  await page.click("[role=tab]:has-text('Game')").catch(() => {});
  await page.waitForTimeout(8000);
  await note("The Game tab", await visibleText(".dock-panel"));
  await page.click("button[aria-label=Playtest]");
  await page.waitForSelector(".playtest-status", { timeout: 180_000 }).catch(() => {});
  await page.waitForTimeout(2000);
  await note("Playtest", await visibleText(".playtest-status"));
  await page.click("[role=tab]:has-text('Assets')").catch(() => {});
  await page.waitForTimeout(1500);
  await note("Assets");
} catch (cause) {
  await note("The script got stuck", cause instanceof Error ? cause.message.split("\n").slice(0, 3).join(" ") : String(cause));
} finally {
  let chat: unknown;
  try {
    chat = existsSync(game) ? JSON.parse(omg(["chat", "show", "--json"], game)).result.data : undefined;
  } catch {
    // No chat.
  }
  writeFileSync(path.join(out, "timeline.json"), `${JSON.stringify({ run: name, seconds: Math.round((Date.now() - started) / 1000), pageErrors, timeline }, null, 2)}\n`);
  if (chat) writeFileSync(path.join(out, "chat.json"), `${JSON.stringify(chat, null, 2)}\n`);
  if (existsSync(game)) cpSync(game, path.join(out, "game"), { recursive: true, filter: (source) => !/[/\\](?:\.godot|\.ohmygame[/\\]chats|node_modules)(?:[/\\]|$)/.test(source) });
  await browser.close();
  try {
    omg(["stop", "--no-start"]);
  } catch {
    // Not running.
  }
  rmSync(work, { recursive: true, force: true });
  const claudeProjects = path.join(os.homedir(), ".claude", "projects");
  for (const folder of existsSync(claudeProjects) ? readdirSync(claudeProjects) : [])
    if (folder.includes(path.basename(work))) rmSync(path.join(claudeProjects, folder), { recursive: true, force: true });
}
console.log(`Output in ${out}`);
