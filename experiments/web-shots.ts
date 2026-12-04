// Screenshots of the built web UI, signed in, in light and dark, against a
// fresh engine with a few sample projects. For checking UI changes by eye.
//
//   bun run build:web && node experiments/web-shots.ts <out-folder> [path[>text] ...]
//
// Paths default to "/"; "/p/meteor-run>Files" clicks the text Files first. Sample projects come from `omg new`, and get a
// playtest so they have covers; meteor-run also gets a few sprites. With
// OMG_SHOTS_EMPTY=1 there are no projects, for the empty state.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { launchBrowser, writePicture } from "../packages/engine/src/index.ts";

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
  for (const name of process.env.OMG_SHOTS_EMPTY === "1" ? [] : ["meteor-run", "tiny-farm"]) {
    omg(["new", name]);
    omg(["play", "--step", "hold right 400", "--settle", "300"], path.join(work, name));
  }
  if (process.env.OMG_SHOTS_EMPTY !== "1") {
    const game = path.join(work, "meteor-run");
    for (const [file, color] of [
      ["assets/ship.png", [79, 91, 213]],
      ["assets/meteor.png", [180, 120, 60]],
      [".ohmygame/media/generated/boss-ship.png", [200, 60, 90]],
    ] as const) {
      mkdirSync(path.dirname(path.join(game, file)), { recursive: true });
      await writePicture(path.join(game, file), sprite(color));
    }
  }
  const browser = await launchBrowser();
  mkdirSync(out, { recursive: true });
  for (const scheme of ["light", "dark"] as const) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: scheme });
    page.on("pageerror", (error) => console.error(`page error: ${error.message}`));
    page.on("requestfailed", (request) => console.error(`failed: ${request.method()} ${request.url()} ${request.failure()?.errorText}`));
    await page.goto(JSON.parse(omg(["open", "--no-browser", "--json"])).result.data.url);
    await page.waitForURL((url) => url.pathname !== "/login");
    for (const [index, shot] of (paths.length ? paths : ["/"]).entries()) {
      const [route = "/", click] = shot.split(">");
      if (index > 0 || route !== "/") await page.goto(new URL(route, page.url()).href);
      // Not "networkidle": the page keeps the event stream open.
      await page.waitForSelector("header");
      await page.waitForTimeout(1500);
      if (click) {
        await page.click(`text=${click}`);
        await page.waitForTimeout(300);
      }
      const file = path.join(out, `${shot.replace(/\W+/g, "-").replace(/^-|-$/g, "") || "home"}-${scheme}.png`);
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

/** A 48×48 diamond on a transparent background. */
function sprite([red, green, blue]: readonly [number, number, number]) {
  const size = 48;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) if (Math.abs(x - 23.5) + Math.abs(y - 23.5) < 22) data.set([red, green, blue, 255], (y * size + x) * 4);
  return { width: size, height: size, data };
}
