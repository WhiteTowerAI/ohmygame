// `node scripts/installed-shots.ts <omg> <out-folder>`: tries an installed omg as a person would, in a temp folder:
// `omg doctor`, a new game played once, then the web UI signed in, Home and the game's page, in light and dark, as
// screenshots in <out-folder>. Fails when a page is blank or reports an error. CI runs it on Windows after install.ps1
// (.github/workflows/ci.yml); the engine's data goes to OMG_HOME, which the caller sets, and the engine is stopped after.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { launchBrowser } from "../packages/engine/src/index.ts";

const [omgPath, out] = process.argv.slice(2);
if (!omgPath || !out || !process.env.OMG_HOME) {
  console.error("Usage: OMG_HOME=<folder> installed-shots.ts <omg> <out-folder>");
  process.exit(2);
}
const games = mkdtempSync(path.join(os.tmpdir(), "omg-installed-"));
const env = { ...process.env, OMG_NO_BROWSER: "1", OMG_NO_UPDATE_CHECK: "1", OMG_KEYCHAIN: "file", OMG_LAN_ADDRESS: "127.0.0.1" };
const omg = (args: string[], cwd = games) => {
  const said = execFileSync(omgPath, args, { cwd, env, encoding: "utf8" });
  console.log(`$ omg ${args.join(" ")}\n${said.trim()}`);
  return said;
};
const errors: string[] = [];

try {
  // Seed first-run onboarding as completed so "/" renders Home directly for the installed smoke screenshots.
  mkdirSync(process.env.OMG_HOME, { recursive: true });
  writeFileSync(path.join(process.env.OMG_HOME, "ui.json"), `${JSON.stringify({ version: 1, values: { "omg.choicesMoved": "1", "omg.onboarding": "done" } })}\n`);
  omg(["doctor"]);
  omg(["new", "first-game"]);
  omg(["play", "--settle", "300"], path.join(games, "first-game"));
  mkdirSync(out, { recursive: true });
  const browser = await launchBrowser();
  try {
    for (const scheme of ["light", "dark"] as const) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme: scheme });
      page.on("pageerror", (error) => errors.push(`${scheme}: ${error.message}`));
      // A failed load's console line doesn't say what it was; the response does.
      page.on("console", (message) => message.type() === "error" && !message.text().startsWith("Failed to load resource") && errors.push(`${scheme}: ${message.text()}`));
      // 428 is an entry's preview asking to be confirmed: a page may ask before it acts.
      page.on("response", (response) => response.status() >= 400 && response.status() !== 428 && errors.push(`${scheme}: ${response.status()} ${response.request().method()} ${response.url()}`));
      await page.goto((JSON.parse(omg(["open", "--no-browser", "--json"])) as { result: { data: { url: string } } }).result.data.url);
      await page.waitForURL((url) => url.pathname !== "/login");
      for (const [name, route, text] of [
        ["home", "/", "first-game"],
        ["game", "/p/first-game", "first-game"],
      ] as const) {
        await page.goto(new URL(route, page.url()).href);
        await page.getByText(text).first().waitFor({ timeout: 30_000 });
        // The engine's event stream keeps the network busy; a moment for pictures and fonts.
        await page.waitForTimeout(1500);
        await page.screenshot({ path: path.join(out, `${name}-${scheme}.png`) });
      }
      await page.close();
    }
  } finally {
    await browser.close();
  }
} finally {
  try {
    execFileSync(omgPath, ["stop", "--no-start"], { env, stdio: "ignore" });
  } catch {
    // Not running.
  }
  rmSync(games, { recursive: true, force: true, maxRetries: 10 });
}
if (errors.length) {
  console.error(`The web UI reported errors:\n${errors.join("\n")}`);
  process.exit(1);
}
console.log(`Screenshots in ${out}`);
