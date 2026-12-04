// Screenshots of the built web UI, signed in, in light and dark, against a
// fresh engine with a few sample projects. For checking UI changes by eye.
//
//   bun run build:web && node experiments/web-shots.ts <out-folder> [path ...]
//
// Paths default to "/". Sample projects come from `omg new`, and get a
// playtest so they have covers.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { launchBrowser } from "../packages/engine/src/index.ts";

const [out, ...paths] = process.argv.slice(2);
if (!out) {
  console.error("Usage: web-shots.ts <out-folder> [path ...]");
  process.exit(2);
}
const root = path.resolve(import.meta.dirname, "..");
const omgBinary = path.join(root, "crates/omg/target/debug/omg");
const work = mkdtempSync(path.join(os.tmpdir(), "omg-web-shots-"));
const env = { ...process.env, OMG_HOME: path.join(work, "home"), OMG_NODE: process.execPath, OMG_NO_BROWSER: "1" };
const omg = (args: string[], cwd = work) => execFileSync(omgBinary, args, { cwd, env, encoding: "utf8" }).trim();

try {
  for (const name of ["meteor-run", "tiny-farm"]) {
    omg(["new", name]);
    omg(["play", "--step", "hold right 400", "--settle", "300"], path.join(work, name));
  }
  const browser = await launchBrowser();
  mkdirSync(out, { recursive: true });
  for (const scheme of ["light", "dark"] as const) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: scheme });
    page.on("pageerror", (error) => console.error(`page error: ${error.message}`));
    await page.goto(JSON.parse(omg(["open", "--no-browser", "--json"])).result.data.url);
    await page.waitForURL((url) => url.pathname !== "/login");
    for (const [index, route] of (paths.length ? paths : ["/"]).entries()) {
      if (index > 0 || route !== "/") await page.goto(new URL(route, page.url()).href);
      await page.waitForLoadState("networkidle");
      const file = path.join(out, `${route.replace(/\W+/g, "-").replace(/^-|-$/g, "") || "home"}-${scheme}.png`);
      await page.screenshot({ path: file });
      console.log(file);
    }
    await page.close();
  }
  await browser.close();
} finally {
  try {
    omg(["stop", "--no-start"]);
  } catch {
    // Not running.
  }
  rmSync(work, { recursive: true, force: true });
}
