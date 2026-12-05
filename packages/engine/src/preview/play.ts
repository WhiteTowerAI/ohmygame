// `omg play`: open a project's preview in headless Chromium, act like a player,
// and report what happened: screenshots, errors, failed loads, the game's state.
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright-core";
import { EngineError } from "../errors.ts";
import { launchBrowser } from "./browser.ts";
import { record } from "./record.ts";

export const STEP_HELP =
  "Steps: `wait <ms>`, `press <key>`, `hold <key>[+<key>] <ms>`, `click <x> <y>` or `click <css selector>`, `type <text>`, `shot`. Keys are browser key names (Enter, Space, ArrowLeft, KeyA) or left, right, up, down, space, enter, esc.";
const MAX_STEP_WAIT_MS = 60_000;
const KEEP_RUNS = 10;
const REPORT = "report.json";
const VIDEO = "recording.webm";
const ALIASES: Record<string, string> = { left: "ArrowLeft", right: "ArrowRight", up: "ArrowUp", down: "ArrowDown", space: "Space", enter: "Enter", esc: "Escape", escape: "Escape", tab: "Tab" };

type Step =
  | { kind: "wait"; ms: number }
  | { kind: "press"; keys: string[] }
  | { kind: "hold"; keys: string[]; ms: number }
  | { kind: "click"; x: number; y: number }
  | { kind: "clickSelector"; selector: string }
  | { kind: "type"; text: string }
  | { kind: "shot" };

const keyName = (key: string) => ALIASES[key.toLowerCase()] ?? key;

/** Reads the steps before anything starts, so a typo costs nothing. */
export function parseSteps(steps: string[]): Step[] {
  const parsed: Step[] = [];
  let waited = 0;
  const fail = (step: string, why: string): never => {
    throw new EngineError("invalid_input", `Step "${step}": ${why}. ${STEP_HELP}`, { next: "omg play --help" });
  };
  const ms = (step: string, value: string | undefined) => {
    const number = Number(value);
    if (!value || !Number.isFinite(number) || number < 0) return fail(step, "needs a time in milliseconds");
    waited += number;
    if (waited > MAX_STEP_WAIT_MS) fail(step, `steps may wait ${MAX_STEP_WAIT_MS / 1000} seconds in all`);
    return number;
  };
  for (const step of steps) {
    const [verb = "", ...rest] = step.trim().split(/\s+/);
    switch (verb.toLowerCase()) {
      case "wait":
        parsed.push({ kind: "wait", ms: ms(step, rest[0]) });
        break;
      case "press":
        if (!rest[0]) fail(step, "needs a key");
        parsed.push({ kind: "press", keys: rest[0]!.split("+").map(keyName) });
        break;
      case "hold":
        if (!rest[0]) fail(step, "needs a key and a time");
        parsed.push({ kind: "hold", keys: rest[0]!.split("+").map(keyName), ms: ms(step, rest[1]) });
        break;
      case "click": {
        const [x, y] = rest.map(Number);
        if (rest.length === 2 && Number.isFinite(x) && Number.isFinite(y)) parsed.push({ kind: "click", x: x!, y: y! });
        else if (rest.length) parsed.push({ kind: "clickSelector", selector: rest.join(" ") });
        else fail(step, "needs x y or a selector");
        break;
      }
      case "type":
        parsed.push({ kind: "type", text: step.trim().slice(4).trimStart() });
        break;
      case "shot":
        parsed.push({ kind: "shot" });
        break;
      default:
        fail(step, `unknown step ${verb}`);
    }
  }
  return parsed;
}

export interface PlayOptions {
  url: string;
  root: string;
  steps: Step[];
  width: number;
  height: number;
  settleMs: number;
  /** Also records the playtest as a video (record.ts). */
  record?: boolean;
  signal: AbortSignal;
  progress(message: string): void;
}

export interface PlayReport {
  title: string;
  screenshots: string[];
  errors: string[];
  console: string[];
  failedRequests: string[];
  /** What the game put in `window.__OHMYGAME_PLAYTEST__`, if anything. */
  state?: unknown;
  /** The step that could not be done; the steps after it were skipped. */
  stoppedAt?: string;
  /** The playtest as a WebM video, with --record. */
  video?: string;
}

export async function play(options: PlayOptions): Promise<PlayReport> {
  const runs = path.join(options.root, ".ohmygame", "playtest");
  const folder = path.join(runs, new Date().toISOString().replace(/[:.]/g, "-"));
  await mkdir(folder, { recursive: true });
  await prune(runs);

  const report: PlayReport = { title: "", screenshots: [], errors: [], console: [], failedRequests: [] };
  const browser = await launchBrowser();
  const abort = () => void browser.close();
  options.signal.addEventListener("abort", abort, { once: true });
  try {
    const page = await browser.newPage({ viewport: { width: options.width, height: options.height } });
    // A playtest plays the game as saved, not with values moved in the tuning panel (tuning.ts).
    await page.addInitScript("window.__omgPlaytest = true");
    const origin = new URL(options.url).origin;
    const local = (url: string) => (url.startsWith(origin) ? url.slice(origin.length) : url);
    page.on("pageerror", (error) => report.errors.length < 50 && report.errors.push(error.message));
    page.on("console", (message) => {
      // Already reported, with the path, under failed loads.
      if (message.text().startsWith("Failed to load resource")) return;
      // Chromium's note that a screenshot read the GPU's pixels: caused by playtesting, not the game.
      if (message.text().includes("GL Driver Message") && message.text().includes("ReadPixels")) return;
      if ((message.type() === "error" || message.type() === "warning") && report.console.length < 50) report.console.push(`${message.type()}: ${message.text()}`);
    });
    page.on("requestfailed", (request) => {
      const reason = request.failure()?.errorText ?? "failed";
      // The page itself cancelled it (Godot's loader drops its first read of the .wasm, for one): not a failed load.
      if (reason === "net::ERR_ABORTED") return;
      report.failedRequests.push(`${request.method()} ${local(request.url())}: ${reason}`);
    });
    page.on("response", (response) => {
      // Browsers ask for a favicon on their own; a game needn't have one.
      if (response.status() >= 400 && new URL(response.url()).pathname !== "/favicon.ico") report.failedRequests.push(`${response.request().method()} ${local(response.url())}: HTTP ${response.status()}`);
    });
    const recording = options.record ? await record(browser, page, options.width, options.height) : undefined;
    options.progress("Opening the game");
    await page.goto(options.url, { waitUntil: "load", timeout: 30_000 });
    await page.waitForTimeout(options.settleMs);
    const shot = async () => {
      const file = path.join(folder, `${report.screenshots.length + 1}.png`);
      await page.screenshot({ path: file });
      report.screenshots.push(file);
    };
    for (const [index, step] of options.steps.entries()) {
      if (options.signal.aborted) throw new EngineError("cancelled", "Playtest cancelled");
      options.progress(`Step ${index + 1} of ${options.steps.length}`);
      try {
        await runStep(page, step, shot);
      } catch (cause) {
        if (options.signal.aborted || !(cause instanceof StepError)) throw cause;
        // Keep what was seen so far, and show where the player got stuck.
        report.stoppedAt = `step ${index + 1} of ${options.steps.length}: ${cause.message}`;
        break;
      }
    }
    await shot();
    report.title = await page.title();
    report.state = await page
      .evaluate(() => {
        const hook = (globalThis as unknown as { __OHMYGAME_PLAYTEST__?: unknown }).__OHMYGAME_PLAYTEST__;
        const value = typeof hook === "function" ? (hook as () => unknown)() : hook;
        return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
      })
      .catch((cause: unknown) => {
        report.errors.push(`__OHMYGAME_PLAYTEST__ could not be read: ${cause instanceof Error ? cause.message.split("\n")[0] : String(cause)}`);
        return undefined;
      });
    if (recording) {
      options.progress("Saving the recording");
      const video = path.join(folder, VIDEO);
      if (await recording.finish(video)) report.video = video;
    }
    await writeFile(path.join(folder, REPORT), `${JSON.stringify({ version: 1, ...report, screenshots: report.screenshots.map((file) => path.basename(file)), ...(report.video ? { video: VIDEO } : {}) }, null, 2)}\n`);
    return report;
  } catch (cause) {
    if (options.signal.aborted) throw new EngineError("cancelled", "Playtest cancelled");
    if (cause instanceof EngineError) throw cause;
    throw new EngineError("failed", `Playtest failed: ${cause instanceof Error ? cause.message.split("\n")[0] : String(cause)}`);
  } finally {
    options.signal.removeEventListener("abort", abort);
    await browser.close().catch(() => {});
  }
}

async function runStep(page: Page, step: Step, shot: () => Promise<void>): Promise<void> {
  switch (step.kind) {
    case "wait":
      return page.waitForTimeout(step.ms);
    case "press":
      return page.keyboard.press(step.keys.join("+"));
    case "hold":
      for (const key of step.keys) await page.keyboard.down(key);
      await page.waitForTimeout(step.ms);
      for (const key of [...step.keys].reverse()) await page.keyboard.up(key);
      return;
    case "click":
      return page.mouse.click(step.x, step.y);
    case "clickSelector":
      // A busy game (a slow renderer) can keep Playwright waiting after the click; the player has clicked by then.
      return page.click(step.selector, { timeout: 5_000, noWaitAfter: true }).catch(async (cause: unknown) => {
        const count = await page.locator(step.selector).count().catch(() => 0);
        const why = count ? whyNotClickable(cause) : "nothing matches it";
        throw new StepError(`could not click ${step.selector}: ${why}`);
      });
    case "type":
      return page.keyboard.type(step.text);
    case "shot":
      return shot();
  }
}

class StepError extends Error {}

/** Playwright's reason a matching element could not be clicked, shortly. */
function whyNotClickable(cause: unknown): string {
  const log = cause instanceof Error ? cause.message : String(cause);
  const cover = /(<[^>\n]{1,80}>)[^\n]*intercepts pointer events/.exec(log);
  if (cover || /intercepts pointer events/.test(log)) return `another element covers it${cover ? ` (${cover[1]})` : ""}`;
  if (/not visible/.test(log)) return "it is not visible";
  if (/not enabled|disabled/.test(log)) return "it is disabled";
  if (/not stable/.test(log)) return "it keeps moving";
  return "it did not become clickable within 5 seconds";
}

/** Keeps the latest runs' screenshots only. */
async function prune(runs: string): Promise<void> {
  const names = (await readdir(runs).catch(() => [] as string[])).sort();
  for (const name of names.slice(0, Math.max(0, names.length - KEEP_RUNS))) await rm(path.join(runs, name), { recursive: true, force: true });
}

export interface Playtest extends Partial<PlayReport> {
  /** When it started. */
  at: string;
  folder: string;
  screenshots: string[];
  /** No report: cancelled, still running, or from before reports were kept. */
  incomplete?: boolean;
}

/** The kept playtests of a project, newest first. */
export async function listPlaytests(root: string, limit = KEEP_RUNS): Promise<Playtest[]> {
  const runs = path.join(root, ".ohmygame", "playtest");
  const names = (await readdir(runs).catch(() => [] as string[])).filter((name) => FOLDER.test(name)).sort().reverse().slice(0, limit);
  return Promise.all(
    names.map(async (name): Promise<Playtest> => {
      const folder = path.join(runs, name);
      const at = name.replace(FOLDER, "$1:$2:$3.$4Z");
      const saved = await readFile(path.join(folder, REPORT), "utf8")
        .then((text) => JSON.parse(text) as PlayReport & { version?: number })
        .catch(() => undefined);
      if (saved?.version === 1) {
        const { version: _version, ...report } = saved;
        return { ...report, at, folder, screenshots: report.screenshots.map((file) => path.join(folder, file)), ...(report.video ? { video: path.join(folder, report.video) } : {}) };
      }
      const shots = (await readdir(folder).catch(() => [] as string[])).filter((file) => /^\d+\.png$/.test(file)).sort((a, b) => Number.parseInt(a) - Number.parseInt(b));
      return { at, folder, screenshots: shots.map((file) => path.join(folder, file)), incomplete: true };
    }),
  );
}

/** Run folders are named by their start time, with the time's colons and dot made dashes. */
const FOLDER = /^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/;
