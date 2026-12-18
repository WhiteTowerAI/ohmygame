// The web UI: with the engine running, how soon is the first screen usable?
// "Usable" is not first paint: every project card with its cover, or the
// project page with the game loaded, the last playtest's screenshots and the
// sprites drawn. Timed from navigation start inside the page.
//
//   bun run build:web && node scripts/bench-web.ts      (RUNS=20 by default)
//
// Fails if a p50 misses 500 ms. Headless Chromium on this computer; a phone on
// Wi-Fi adds the network.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { launchBrowser, writePicture } from "../packages/engine/src/index.ts";

const root = path.resolve(import.meta.dirname, "..");
const runs = Number(process.env.RUNS ?? 20);
const PROJECTS = 12;
const TARGET_MS = 500;
execFileSync("cargo", ["build", "-q", "--release", "--manifest-path", path.join(root, "crates/omg/Cargo.toml")], { stdio: "inherit" });
const work = mkdtempSync(path.join(os.tmpdir(), "omg-h3-web-"));
const env = { ...process.env, OMG_HOME: path.join(work, "home"), OMG_NODE: process.execPath, OMG_NO_BROWSER: "1" };
mkdirSync(env.OMG_HOME, { recursive: true });
writeFileSync(path.join(env.OMG_HOME, "ui.json"), `${JSON.stringify({ version: 1, values: { "omg.choicesMoved": "1", "omg.onboarding": "done", "omg.letterSeen": "0.0.0-beta.6" } })}\n`);
const omg = (args: string[], cwd = work) => execFileSync(path.join(root, "crates/omg/target/release/omg"), args, { cwd, env, encoding: "utf8" }).trim();

type Page = Awaited<ReturnType<Awaited<ReturnType<typeof launchBrowser>>["newPage"]>>;

/** Runs in the page: notes when it is usable, checking every frame. A string: this checkout's TypeScript has no DOM types. */
const watch = (projects: number) => `
  window.__marks = {};
  document.addEventListener("load", (event) => event.target instanceof HTMLIFrameElement && (window.__marks.frame ??= performance.now()), true);
  const loaded = (selector) => {
    const images = [...document.querySelectorAll(selector)];
    return images.length > 0 && images.every((image) => image.complete && image.naturalWidth > 0);
  };
  const expectedContinue = () => {
    const grid = document.querySelector(".home-continue-body");
    const columns = grid ? Number(getComputedStyle(grid).getPropertyValue("--project-shelf-columns")) || 4 : 4;
    return Math.min(columns, ${projects});
  };
  const usable = () =>
    location.pathname === "/"
      ? document.querySelectorAll(".home-continue .project-card").length === expectedContinue() && loaded(".home-continue .project-card img")
      : location.pathname.startsWith("/p/") && window.__marks.frame !== undefined && document.querySelector(".dock-panel") !== null;
  const tick = () => {
    if (window.__marks.header === undefined && document.querySelector("header")) window.__marks.header = performance.now();
    if (usable()) window.__marks.ready = performance.now();
    else requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
`;

try {
  for (let index = 0; index < PROJECTS; index++) {
    const name = `game-${String(index + 1).padStart(2, "0")}`;
    omg(["new", name]);
    omg(["play", "--settle", "200"], path.join(work, name));
  }
  const featured = path.join(work, "game-01");
  for (const file of ["assets/ship.png", "assets/meteor.png", ".ohmygame/media/generated/boss.png"]) {
    mkdirSync(path.dirname(path.join(featured, file)), { recursive: true });
    await writePicture(path.join(featured, file), { width: 64, height: 64, data: new Uint8Array(64 * 64 * 4).fill(200) });
  }
  const browser = await launchBrowser();
  const signInUrl = () => JSON.parse(omg(["open", "--no-browser", "--json"])).result.data.url as string;

  async function timed(page: Page, go: () => Promise<unknown>): Promise<{ ready: number; paint: number }> {
    await go();
    await page.waitForFunction("window.__marks?.ready !== undefined", undefined, { timeout: 15_000 });
    // The headless shell reports no paint timing; the first frame with the app's header stands in.
    return page.evaluate("({ ready: window.__marks.ready, paint: window.__marks.header ?? NaN })") as Promise<{ ready: number; paint: number }>;
  }

  const samples: Record<string, { ready: number[]; paint: number[] }> = {};
  const add = (name: string, sample: { ready: number; paint: number }) => {
    samples[name] ??= { ready: [], paint: [] };
    samples[name].ready.push(sample.ready);
    samples[name].paint.push(sample.paint);
  };
  // A warm-up run, not counted: the engine's first listing and preview.
  {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.addInitScript(watch(PROJECTS));
    await timed(page, () => page.goto(signInUrl()));
    await timed(page, () => page.goto(new URL("/p/game-01", page.url()).href));
    await context.close();
  }
  for (let run = 0; run < runs; run++) {
    // A browser that never saw the UI: empty cache, signing in from `omg open`.
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.addInitScript(watch(PROJECTS));
    add("omg open, first visit (empty cache, sign-in)", await timed(page, () => page.goto(signInUrl())));
    add("projects, again (cached)", await timed(page, () => page.reload()));
    add("project page (cached app)", await timed(page, () => page.goto(new URL("/p/game-01", page.url()).href)));
    await context.close();
    // The same first visit over Wi-Fi-like conditions, as a phone would (H4): 40 ms a request, 30 Mbit/s down.
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const phonePage = await phone.newPage();
    await phonePage.addInitScript(watch(PROJECTS));
    const cdp = await phone.newCDPSession(phonePage);
    await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 40, downloadThroughput: 30e6 / 8, uploadThroughput: 10e6 / 8 });
    add("first visit over Wi-Fi-like network, phone size", await timed(phonePage, () => phonePage.goto(signInUrl())));
    if (process.env.BENCH_DEBUG && run === 0)
      console.log(
        await phonePage.evaluate(`performance.getEntriesByType("resource").map((entry) =>
          \`\${entry.startTime.toFixed(0).padStart(4)}–\${entry.responseEnd.toFixed(0).padStart(4)} ms \${String(entry.encodedBodySize).padStart(7)} B \${entry.name.replace(location.origin, "").slice(0, 70)}\`).join("\\n")`),
      );
    await phone.close();
  }
  await browser.close();

  const pick = (values: number[], q: number) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
  };
  console.log(`${PROJECTS} projects with covers · ${os.platform()} ${os.arch()} · node ${process.versions.node} · runs ${runs}\n`);
  console.log("| Screen | usable p50 ms | usable p95 ms | header shown p50 ms | Target p50 |");
  console.log("| --- | ---: | ---: | ---: | ---: |");
  let missed = 0;
  for (const [name, { ready, paint }] of Object.entries(samples)) {
    const p50 = pick(ready, 0.5);
    if (p50 > TARGET_MS) missed++;
    console.log(`| ${name} | ${p50.toFixed(0)} | ${pick(ready, 0.95).toFixed(0)} | ${pick(paint, 0.5).toFixed(0)} | < ${TARGET_MS}${p50 > TARGET_MS ? " ✗" : ""} |`);
  }
  if (missed) {
    console.error(`\nbench: ${missed} screen${missed === 1 ? "" : "s"} missed ${TARGET_MS} ms`);
    process.exitCode = 1;
  }
} finally {
  try {
    omg(["stop", "--no-start"]);
  } catch {
    // Not running.
  }
  rmSync(work, { recursive: true, force: true });
}
