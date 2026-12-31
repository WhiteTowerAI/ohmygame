// `omg play`: open a project's preview in a headless browser (Chromium by default, or opt-in WebKit), act like a
// player, and report what happened: screenshots, errors, failed loads, the game's state.
import { randomBytes } from "node:crypto";
import { lstat, mkdir, open, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page, Request } from "playwright-core";
import { EngineError } from "../core/errors.ts";
import { isWithinPath } from "../core/relative.ts";
import { sortPlaytestShots } from "../project/registry.ts";
import { closeBrowser, launchBrowser, type PlayEngine, withTimeout } from "./browser.ts";
import { record, type RecordingAudio } from "./record.ts";

export const STEP_HELP =
  "Steps: `wait <ms>` or `wait <css selector>` (until it shows, up to 10 seconds), `press <key>`, `hold <key>[+<key>] <ms>`, `click <x> <y>` or `click <css selector>`, `type <text>`, `expect visible <selector>`, `expect focused <selector>`, `expect text <selector> <text>`, `shot`; `wait <ms>` and `hold` steps get 60 seconds in all. Keys are browser key names (Enter, Space, ArrowLeft, KeyA) or left, right, up, down, space, enter, esc.";
export const PLAYERS_HELP =
  "With --players N, each player is a separate browser (a separate guest): `2: click text=Join` is one player's step, a step without a number is every player's at the same time, and `type {{1:#code}}` types the text of #code on player 1's page (an invite code).";
/** As many as OhMyGame's playtests had. */
export const MAX_PLAYERS = 4;
const MAX_STEP_WAIT_MS = 60_000;
const READ_TIMEOUT_MS = 5_000;
const KEEP_RUNS = 10;
const MAX_REPORT_LINES = 50;
const MAX_LINE_CHARS = 1_000;
const MAX_STATE_BYTES = 512 * 1024;
const SHOT_JPEG_QUALITY = 82;
const REPORT = "report.json";
const STATE_FILE = "state.json";
const VIDEO = "recording.webm";
const VIDEO_MAGIC = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);

/** True when a playtest console line is an error (single-player `"error: ..."` or multiplayer `"player N: error: ..."`). */
export const isConsoleError = (line: string): boolean => /^(?:player \d+:\s*)?error(?::|\b)/i.test(line);

const clipLine = (text: string): string => (text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS)}…` : text);

// Active run folders (canonicalized) so concurrent `prune()` calls never delete an in-flight playtest or recording.
const activeRuns = new Set<string>();
const ALIASES: Record<string, string> = { left: "ArrowLeft", right: "ArrowRight", up: "ArrowUp", down: "ArrowDown", space: "Space", enter: "Enter", esc: "Escape", escape: "Escape", tab: "Tab" };

type Step = Action & {
  /** The player who does it (1-based); every player at once when missing. */
  player?: number;
};
type Action =
  | { kind: "wait"; ms: number }
  | { kind: "waitFor"; selector: string }
  | { kind: "press"; keys: string[] }
  | { kind: "hold"; keys: string[]; ms: number }
  | { kind: "click"; x: number; y: number }
  | { kind: "clickSelector"; selector: string }
  | { kind: "type"; text: string }
  | { kind: "expectVisible"; selector: string }
  | { kind: "expectFocused"; selector: string }
  | { kind: "expectText"; selector: string; text: string }
  | { kind: "shot" };

const keyName = (key: string) => ALIASES[key.toLowerCase()] ?? key;

/** Reads the steps before anything starts, so a typo costs nothing. */
export function parseSteps(steps: string[], players = 1): Step[] {
  const parsed: Step[] = [];
  let waited = 0;
  const fail = (step: string, why: string): never => {
    throw new EngineError("invalid_input", `Step "${step}": ${why}. ${STEP_HELP}`, { next: "omg play --help" });
  };
  const ms = (step: string, value: string | undefined) => {
    const number = Number(value);
    if (!value || !Number.isFinite(number) || number < 0) return fail(step, "needs a time in milliseconds");
    waited += number;
    return number;
  };
  for (const step of steps) {
    const numbered = /^(\d+):\s*(.*)$/s.exec(step.trim());
    const player = numbered ? Number(numbered[1]) : undefined;
    if (player !== undefined && (players === 1 || player < 1 || player > players)) fail(step, players === 1 ? "names a player, which needs --players" : `there are players 1 to ${players}`);
    const text = numbered ? numbered[2]! : step.trim();
    const [verb = "", ...rest] = text.split(/\s+/);
    const before = parsed.length;
    switch (verb.toLowerCase()) {
      case "wait":
        // A number waits that long; anything else is a selector to wait for, such as an invite code appearing.
        if (rest.length && !/^\d+(\.\d+)?$/.test(rest[0]!)) parsed.push({ kind: "waitFor", selector: rest.join(" ") });
        else parsed.push({ kind: "wait", ms: ms(step, rest[0]) });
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
        parsed.push({ kind: "type", text: text.slice(4).trimStart() });
        for (const [, from] of text.matchAll(/\{\{(\d+):[^}]+\}\}/g)) if (Number(from) < 1 || Number(from) > players) fail(step, `{{${from}:…}} names a player there isn't`);
        break;
      case "expect": {
        const sub = (rest[0] ?? "").toLowerCase();
        if (sub === "visible") {
          const selector = rest.slice(1).join(" ").trim();
          if (!selector) fail(step, "expect visible needs a selector");
          parsed.push({ kind: "expectVisible", selector });
        } else if (sub === "focused") {
          const selector = rest.slice(1).join(" ").trim();
          if (!selector) fail(step, "expect focused needs a selector");
          parsed.push({ kind: "expectFocused", selector });
        } else if (sub === "text") {
          const selector = rest[1]?.trim() ?? "";
          const expected = rest.slice(2).join(" ").trim();
          if (!selector || !expected) fail(step, "expect text needs a selector and expected text");
          parsed.push({ kind: "expectText", selector, text: expected });
        } else {
          fail(step, `unknown expect check "${rest[0] ?? ""}" (use visible, focused, or text)`);
        }
        break;
      }
      case "shot":
        parsed.push({ kind: "shot" });
        break;
      default:
        fail(step, `unknown step ${verb}`);
    }
    if (player !== undefined) parsed[before]!.player = player;
  }
  if (waited > MAX_STEP_WAIT_MS)
    throw new EngineError("invalid_input", `The steps wait and hold ${waited / 1000} seconds in all; a playtest gets ${MAX_STEP_WAIT_MS / 1000}. Wait for what should show instead (\`wait <css selector>\`), or split it into playtests.`, { next: "omg play --help" });
  return parsed;
}

export interface PlayDiagnostics {
  /** Approximate frames per second on the main thread during the run. */
  fps: number;
  /** Longest animation-frame gap after load (milliseconds), or 0 when smooth. */
  maxStallMs: number;
  /** WebGL context losses seen during the run. */
  contextLost?: number;
  /** WebGL extensions requested that returned null. */
  missingExtensions?: string[];
  /** Media MIME types `canPlayType()` refused. */
  unsupportedMedia?: string[];
  /** 2D canvas operations that are slow or ignored on WebKit when used. */
  canvas2d?: { radial?: number; shadow?: number; filter?: true };
}

export interface PlayOptions {
  url: string;
  root: string;
  steps: Step[];
  width: number;
  height: number;
  settleMs: number;
  /** Browser engine: Chromium by default; WebKit when checking Safari/iOS/macOS desktop behavior. */
  engine?: PlayEngine;
  /** Also records the playtest as a video (record.ts); one player only, Chromium only. */
  record?: boolean;
  /** Capture game audio when recording (default true; pass false for silent recording). */
  audio?: boolean;
  /** Separate browsers playing together (multiplayer); 1 by default. */
  players?: number;
  signal: AbortSignal;
  progress(message: string): void;
}

export interface PlayReport {
  title: string;
  /** Set when played in a non-default engine (e.g. WebKit). */
  engine?: PlayEngine;
  screenshots: string[];
  errors: string[];
  console: string[];
  failedRequests: string[];
  /** What the game put in `window.__OHMYGAME_PLAYTEST__`, if anything; with several players, each one's, in order. */
  state?: unknown;
  /** With several players: how many, and whether their pages saw the same room (from the SDK's snapshot). */
  players?: number;
  rooms?: string;
  /** Frame timing and WebKit compatibility signals, collected under `--engine webkit`. */
  diagnostics?: PlayDiagnostics;
  /** The step that could not be done; the steps after it were skipped. */
  stoppedAt?: string;
  /** The playtest as a WebM video, with --record. */
  video?: string;
  /** Audio capture summary when recorded with audio enabled. */
  audio?: RecordingAudio;
  /** Why --record made no video. */
  noVideo?: string;
}

/** Injected at document start on `--engine webkit` to capture stalls, fps and WebKit-specific gaps. */
const WEBKIT_PROBE = `(() => {
  if (window !== window.top) return;
  const d = (window.__omgDiagnostics = {
    frames: [], maxStallMs: 0, contextLost: 0, missingExtensions: [], unsupportedMedia: [],
    canvas2d: { radial: 0, shadow: 0, filter: false },
  });
  const contexts2d = [];
  const push = (list, value, max) => { if (value && list.length < max && !list.includes(value)) list.push(value); };
  let last = 0, loadedAt = null;
  addEventListener("load", () => { loadedAt = performance.now(); });
  const tick = (time) => {
    const afterLoad = loadedAt !== null ? time > loadedAt : document.readyState === "complete";
    if (last && afterLoad && time - last > 100) d.maxStallMs = Math.max(d.maxStallMs, Math.round(time - last));
    last = time;
    d.frames.push(time);
    if (d.frames.length > 400) d.frames.shift();
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  const getContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (kind, ...rest) {
    const context = getContext.call(this, kind, ...rest);
    if (context && String(kind) === "2d" && contexts2d.length < 20 && !contexts2d.includes(context)) contexts2d.push(context);
    if (context && /webgl/.test(String(kind)) && !this.__omgWatched) {
      this.__omgWatched = true;
      this.addEventListener("webglcontextlost", () => { d.contextLost++; });
    }
    return context;
  };
  for (const Context of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
    if (!Context) continue;
    const getExtension = Context.prototype.getExtension;
    Context.prototype.getExtension = function (name) {
      const extension = getExtension.call(this, name);
      if (!extension) push(d.missingExtensions, String(name), 20);
      return extension;
    };
  }
  const C2D = window.CanvasRenderingContext2D && CanvasRenderingContext2D.prototype;
  if (C2D) {
    const radial = C2D.createRadialGradient;
    C2D.createRadialGradient = function (...args) { d.canvas2d.radial++; return radial.apply(this, args); };
    const shadow = Object.getOwnPropertyDescriptor(C2D, "shadowBlur");
    if (shadow && shadow.set) {
      Object.defineProperty(C2D, "shadowBlur", { ...shadow, set(value) { if (Number(value) > 0) d.canvas2d.shadow++; shadow.set.call(this, value); } });
    }
    const filter = Object.getOwnPropertyDescriptor(C2D, "filter");
    if (filter && filter.set) {
      Object.defineProperty(C2D, "filter", { ...filter, set(value) { if (value && value !== "none") d.canvas2d.filter = true; filter.set.call(this, value); } });
    }
  }
  d.read = () => ({
    ...d,
    canvas2d: {
      ...d.canvas2d,
      // Without CanvasFiltersEnabled, assigning ctx.filter creates an own property; check it without altering "filter" in ctx.
      filter: d.canvas2d.filter || contexts2d.some((ctx) => Object.prototype.hasOwnProperty.call(ctx, "filter")),
    },
  });
  const canPlayType = HTMLMediaElement.prototype.canPlayType;
  HTMLMediaElement.prototype.canPlayType = function (type) {
    const answer = canPlayType.call(this, type);
    if (!answer) push(d.unsupportedMedia, String(type), 10);
    return answer;
  };
})();`;

export async function play(options: PlayOptions): Promise<PlayReport> {
  const players = options.players ?? 1;
  const engine = options.engine ?? "chromium";
  if (players > 1 && options.record) throw new EngineError("invalid_input", "--record films one player; leave it out with --players.");
  if (engine === "webkit" && options.record) throw new EngineError("invalid_input", "--record uses Chromium; leave it out with --engine webkit.");
  if (options.signal.aborted) throw new EngineError("cancelled", "Playtest cancelled");
  const runs = await safePlaytestDir(options.root, true);
  const folder = await allocateRunFolder(runs);
  const activeKey = path.resolve(folder);
  activeRuns.add(activeKey);

  const report: PlayReport = {
    title: "",
    ...(engine === "webkit" ? { engine } : {}),
    screenshots: [],
    errors: [],
    console: [],
    failedRequests: [],
    ...(players > 1 ? { players } : {}),
  };
  let browser: Awaited<ReturnType<typeof launchBrowser>> | undefined;
  let closingBrowser: Promise<void> | undefined;
  const stopBrowser = () => (browser ? (closingBrowser ??= closeBrowser(browser)) : Promise.resolve());
  let disconnected = false;
  const abort = () => void stopBrowser();
  try {
    await prune(runs);
    browser = await launchBrowser(engine);
    if (options.signal.aborted) {
      await stopBrowser();
      throw new EngineError("cancelled", "Playtest cancelled");
    }
    browser.on("disconnected", () => {
      if (!closingBrowser && !options.signal.aborted) {
        disconnected = true;
        if (report.errors.length < MAX_REPORT_LINES) report.errors.push("browser disconnected unexpectedly");
      }
    });
    options.signal.addEventListener("abort", abort, { once: true });
    // With several players, the SDK's room client reports each page's room to the playtest (snapshot()).
    const url = new URL(options.url);
    if (players > 1) url.searchParams.set("ohmygamePlaytest", "1");
    const origin = url.origin;
    const local = (address: string) => (address.startsWith(origin) ? address.slice(origin.length) : address);
    let omittedFailedRequests = 0;
    const pushFailedRequest = (entry: string) => {
      if (report.failedRequests.length < MAX_REPORT_LINES) report.failedRequests.push(clipLine(entry));
      else omittedFailedRequests += 1;
    };
    const pages: Page[] = [];
    for (let player = 1; player <= players; player++) {
      // Each player a browser of their own: own storage, so own guest, as on two computers.
      const context = await browser.newContext({ viewport: { width: options.width, height: options.height } });
      const page = await context.newPage();
      const who = players > 1 ? `player ${player}: ` : "";
      // A playtest plays the game alone, without the bridge to the page that shows it (bridge.ts).
      await page.addInitScript("window.__omgPlaytest = true");
      if (engine === "webkit" && player === 1) await page.addInitScript(WEBKIT_PROBE);
      page.on("pageerror", (error) => report.errors.length < MAX_REPORT_LINES && report.errors.push(clipLine(who + error.message)));
      page.on("crash", () => report.errors.length < MAX_REPORT_LINES && report.errors.push(`${who}page crashed`));
      page.on("console", (message) => {
        // Already reported, with the path, under failed loads.
        if (message.text().startsWith("Failed to load resource")) return;
        // Chromium's note that a screenshot read the GPU's pixels: caused by playtesting, not the game.
        if (message.text().includes("GL Driver Message") && message.text().includes("ReadPixels")) return;
        if (message.type() === "error" || message.type() === "warning") {
          const entry = clipLine(`${who}${message.type()}: ${message.text()}`);
          if (report.console.length < MAX_REPORT_LINES) {
            report.console.push(entry);
          } else if (message.type() === "error") {
            // Never let a warning flood drop a console error.
            const warnAt = report.console.findIndex((line) => !isConsoleError(line));
            if (warnAt >= 0) {
              report.console.splice(warnAt, 1);
              report.console.push(entry);
            }
          }
        }
      });
      const isNavCancelled = trackPageNavigations(page);
      page.on("requestfailed", (request) => {
        const reason = request.failure()?.errorText ?? "failed";
        // Leaving the page (navigation, redirect, reload) drops in-flight loads; Chromium reports those as net::ERR_FAILED or net::ERR_ABORTED.
        if (isNavCancelled(request, reason)) return;
        // The page itself cancelled it (Godot's loader drops its first read of the .wasm, for one): not a failed load.
        if (reason === "net::ERR_ABORTED" || reason === "cancelled" || reason === "Load request cancelled") return;
        pushFailedRequest(`${who}${request.method()} ${local(request.url())}: ${reason}`);
      });
      page.on("response", (response) => {
        // Browsers ask for a favicon on their own; a game needn't have one.
        if (response.status() >= 400 && new URL(response.url()).pathname !== "/favicon.ico") pushFailedRequest(`${who}${response.request().method()} ${local(response.url())}: HTTP ${response.status()}`);
      });
      pages.push(page);
    }
    const recording = options.record ? await record(browser, pages[0]!, { width: options.width, height: options.height, audio: options.audio }) : undefined;
    options.progress(players > 1 ? `Opening the game for ${players} players` : "Opening the game");
    await Promise.all(pages.map((page) => page.goto(url.href, { waitUntil: "load", timeout: 30_000 })));
    await pages[0]!.waitForTimeout(options.settleMs);
    const shot = async (player: number) => {
      const file = path.join(folder, players > 1 ? `${report.screenshots.length + 1}-p${player}.jpg` : `${report.screenshots.length + 1}.jpg`);
      report.screenshots.push(file);
      await pages[player - 1]!.screenshot({ path: file, type: "jpeg", quality: SHOT_JPEG_QUALITY });
    };
    for (const [index, step] of options.steps.entries()) {
      if (options.signal.aborted) throw new EngineError("cancelled", "Playtest cancelled");
      options.progress(`Step ${index + 1} of ${options.steps.length}`);
      try {
        // A step for every player happens on every page at once (players moving together).
        const who = step.player ? [step.player] : pages.map((_page, at) => at + 1);
        await Promise.all(who.map((player) => runStep(pages, player, step, shot)));
      } catch (cause) {
        if (options.signal.aborted || !(cause instanceof StepError)) throw cause;
        // Keep what was seen so far, and show where the player got stuck.
        report.stoppedAt = `step ${index + 1} of ${options.steps.length}: ${cause.message}`;
        break;
      }
    }
    for (let player = 1; player <= players; player++) await shot(player);
    report.title = clipLine(await withTimeout(pages[0]!.title(), READ_TIMEOUT_MS, "reading page title").catch(() => ""));
    const states = await Promise.all(
      pages.map((page, at) =>
        withTimeout(
          page.evaluate(() => {
            const hook = (globalThis as unknown as { __OHMYGAME_PLAYTEST__?: unknown }).__OHMYGAME_PLAYTEST__;
            // A function, an object with snapshot() (OhMyGame's playtest bridge, and the SDK's room client), or the state itself.
            const snapshot = typeof hook === "object" && hook !== null ? (hook as { snapshot?: unknown }).snapshot : undefined;
            const value = typeof hook === "function" ? (hook as () => unknown)() : typeof snapshot === "function" ? (snapshot as () => unknown).call(hook) : hook;
            return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
          }),
          READ_TIMEOUT_MS,
          "reading __OHMYGAME_PLAYTEST__",
        ).catch((cause: unknown) => {
          if (report.errors.length < MAX_REPORT_LINES) {
            report.errors.push(clipLine(`${players > 1 ? `player ${at + 1}: ` : ""}__OHMYGAME_PLAYTEST__ could not be read: ${cause instanceof Error ? cause.message.split("\n")[0] : String(cause)}`));
          }
          return undefined;
        }),
      ),
    );
    if (players > 1) {
      if (states.some((state) => state !== undefined)) report.state = states;
      const rooms = compareRooms(states);
      if (rooms) report.rooms = clipLine(rooms);
    } else if (states[0] !== undefined) report.state = states[0];
    let savedState: unknown = report.state;
    if (report.state !== undefined) {
      const serialized = JSON.stringify(report.state);
      const bytes = serialized ? Buffer.byteLength(serialized, "utf8") : 0;
      if (bytes > MAX_STATE_BYTES) {
        const statePath = path.join(folder, STATE_FILE);
        await writeFile(statePath, `${serialized}\n`);
        report.state = { truncated: true, bytes, file: statePath };
        savedState = { truncated: true, bytes, file: STATE_FILE };
      }
    }
    if (engine === "webkit") {
      const diagnostics = await readDiagnostics(pages[0]!);
      if (diagnostics) report.diagnostics = diagnostics;
    }
    if (recording) {
      options.progress("Saving the recording");
      const video = path.join(folder, VIDEO);
      const saved = await recording.finish(video);
      if (saved.saved) {
        report.video = video;
        if (saved.audio) report.audio = saved.audio;
      } else report.noVideo = saved.why;
    }
    if (omittedFailedRequests > 0) {
      report.failedRequests.push(`… (${omittedFailedRequests} more failed ${omittedFailedRequests === 1 ? "request" : "requests"} omitted)`);
    }
    await writeFile(
      path.join(folder, REPORT),
      `${JSON.stringify({ version: 1, ...report, ...(savedState !== undefined ? { state: savedState } : {}), screenshots: report.screenshots.map((file) => path.basename(file)), ...(report.video ? { video: VIDEO } : {}) }, null, 2)}\n`,
    );
    return report;
  } catch (cause) {
    if (options.signal.aborted) throw new EngineError("cancelled", "Playtest cancelled");
    if (cause instanceof EngineError) throw cause;
    if (disconnected) throw new EngineError("failed", "Playtest failed: browser disconnected unexpectedly");
    throw new EngineError("failed", `Playtest failed: ${cause instanceof Error ? cause.message.split("\n")[0] : String(cause)}`);
  } finally {
    options.signal.removeEventListener("abort", abort);
    await stopBrowser();
    // Keep `activeKey` protected while pruning so a finishing run never deletes its own folder before returning.
    await prune(runs).catch(() => {});
    activeRuns.delete(activeKey);
  }
}

interface RawDiagnostics {
  frames: number[];
  maxStallMs: number;
  contextLost: number;
  missingExtensions: string[];
  unsupportedMedia: string[];
  canvas2d: { radial: number; shadow: number; filter: boolean };
}

/** Reads the frame timing and WebKit compatibility signals collected by `WEBKIT_PROBE`. */
async function readDiagnostics(page: Page): Promise<PlayDiagnostics | undefined> {
  const raw = await withTimeout(
    page.evaluate(() => (globalThis as unknown as { __omgDiagnostics?: { read(): RawDiagnostics } }).__omgDiagnostics?.read() ?? null),
    READ_TIMEOUT_MS,
    "reading diagnostics",
  ).catch(() => null);
  if (!raw) return undefined;
  let fps = 0;
  if (raw.frames.length >= 2) {
    const end = raw.frames.at(-1)!;
    const span = Math.min(3000, end - raw.frames[0]!);
    if (span > 0) fps = Math.round((raw.frames.filter((time) => time > end - span).length * 1000) / span);
  }
  const canvas2d: NonNullable<PlayDiagnostics["canvas2d"]> = {
    ...(raw.canvas2d.radial ? { radial: raw.canvas2d.radial } : {}),
    ...(raw.canvas2d.shadow ? { shadow: raw.canvas2d.shadow } : {}),
    ...(raw.canvas2d.filter ? { filter: true as const } : {}),
  };
  return {
    fps,
    maxStallMs: raw.maxStallMs,
    ...(raw.contextLost ? { contextLost: raw.contextLost } : {}),
    ...(raw.missingExtensions.length ? { missingExtensions: raw.missingExtensions } : {}),
    ...(raw.unsupportedMedia.length ? { unsupportedMedia: raw.unsupportedMedia } : {}),
    ...(Object.keys(canvas2d).length ? { canvas2d } : {}),
  };
}

interface RoomView {
  roomId?: string;
  sequence?: number;
  phase?: string;
  players?: unknown[];
}

/**
 * Whether the players' pages saw the same room, from the SDK room client's snapshot ({ multiplayer: { roomId,
 * sequence, phase, players } }); undefined when no page reported one.
 */
export function compareRooms(states: unknown[]): string | undefined {
  const views = states.map((state) => (state as { multiplayer?: RoomView } | undefined)?.multiplayer);
  if (!views.some(Boolean)) return undefined;
  const describe = (view: RoomView | undefined, at: number) =>
    view?.roomId ? `player ${at + 1} in ${view.roomId} at ${view.sequence ?? "?"} (${view.phase ?? "?"}, ${view.players?.length ?? "?"} seated)` : `player ${at + 1} in no room`;
  const same = views.every((view) => view?.roomId && view.roomId === views[0]?.roomId && view.sequence === views[0]?.sequence);
  return same ? `all ${views.length} players in ${views[0]!.roomId} at ${views[0]!.sequence} (${views[0]!.phase ?? "?"})` : `not the same: ${views.map(describe).join("; ")}`;
}

async function runStep(pages: Page[], player: number, step: Step, shot: (player: number) => Promise<void>): Promise<void> {
  const page = pages[player - 1]!;
  switch (step.kind) {
    case "wait":
      return page.waitForTimeout(step.ms);
    case "waitFor":
      return page
        .locator(step.selector)
        .first()
        .waitFor({ state: "visible", timeout: WAIT_FOR_MS })
        .catch(() => {
          throw new StepError(`${step.selector} didn't show within ${WAIT_FOR_MS / 1000} seconds`);
        });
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
    case "type": {
      // {{2:#code}}: what another player's page shows there, such as an invite code.
      let text = step.text;
      for (const [whole, from, selector] of step.text.matchAll(/\{\{(\d+):([^}]+)\}\}/g)) {
        // The code may come a moment after the click that asked for it: wait for text, not just the element.
        const there = pages[Number(from) - 1]!.locator(selector!.trim()).first();
        let shown: string | null = null;
        for (const deadline = Date.now() + 5_000; !shown?.trim() && Date.now() < deadline; ) {
          shown = await there.textContent({ timeout: Math.max(1, deadline - Date.now()) }).catch(() => null);
          if (!shown?.trim()) await pages[Number(from) - 1]!.waitForTimeout(100);
        }
        if (!shown?.trim()) throw new StepError(`player ${from}'s page shows nothing at ${selector!.trim()}`);
        text = text.replace(whole!, shown.trim());
      }
      return page.keyboard.type(text);
    }
    case "expectVisible": {
      const visible = await page.locator(step.selector).first().isVisible().catch(() => false);
      if (!visible) throw new StepError(`expected ${step.selector} to be visible`);
      return;
    }
    case "expectFocused": {
      const locator = page.locator(step.selector).first();
      const count = await locator.count().catch(() => 0);
      if (!count) throw new StepError(`expected ${step.selector} to be focused, but nothing matches it`);
      const focused = await locator
        .evaluate((el) => {
          const doc = (globalThis as unknown as { document?: { activeElement?: unknown } }).document;
          const active = doc?.activeElement;
          const node = el as { contains?: (other: unknown) => boolean };
          return active === el || Boolean(active && node.contains?.(active));
        })
        .catch(() => false);
      if (!focused) {
        const actual = await page
          .evaluate<string>(`(() => {
            const el = document.activeElement;
            if (!el) return "none";
            return el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") + (typeof el.className === "string" && el.className.trim() ? "." + el.className.trim().split(/\\s+/).join(".") : "");
          })()`)
          .catch(() => "unknown");
        throw new StepError(`expected ${step.selector} to be focused (activeElement is ${actual})`);
      }
      return;
    }
    case "expectText": {
      const locator = page.locator(step.selector).first();
      const count = await locator.count().catch(() => 0);
      if (!count) throw new StepError(`expected ${step.selector} to contain "${step.text}", but nothing matches it`);
      const actual = ((await locator.innerText({ timeout: 3_000 }).catch(() => locator.textContent({ timeout: 3_000 }))) ?? "").trim();
      if (!actual.includes(step.text)) {
        const snippet = actual.length > 120 ? `${actual.slice(0, 120)}…` : actual;
        throw new StepError(`expected ${step.selector} to contain "${step.text}", got "${snippet}"`);
      }
      return;
    }
    case "shot":
      return shot(player);
  }
}

/** How long `wait <selector>` waits for it. */
const WAIT_FOR_MS = 10_000;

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

/** Allocates a unique run folder, appending a short suffix if another run started in the same millisecond. */
async function allocateRunFolder(runs: string): Promise<string> {
  const base = new Date().toISOString().replace(/[:.]/g, "-");
  for (let attempt = 0; attempt < 8; attempt++) {
    const name = attempt === 0 ? base : `${base}-${randomBytes(3).toString("hex")}`;
    const folder = path.join(runs, name);
    try {
      await mkdir(folder);
      return folder;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException)?.code === "EEXIST") continue;
      throw cause;
    }
  }
  const fallback = path.join(runs, `${base}-${randomBytes(6).toString("hex")}`);
  await mkdir(fallback);
  return fallback;
}

/** Validates that `.ohmygame/playtest` stays inside the canonical project root and never traverses symlinks. */
async function safePlaytestDir(root: string, create: boolean): Promise<string> {
  const rootReal = await realpath(root).catch(() => path.resolve(root));
  const omgDir = path.join(rootReal, ".ohmygame");
  const omgInfo = await lstat(omgDir).catch(() => undefined);
  if (omgInfo) {
    if (omgInfo.isSymbolicLink() || !omgInfo.isDirectory()) throw new EngineError("invalid_input", ".ohmygame must be a folder inside the project.");
  } else if (create) {
    await mkdir(omgDir);
  }
  const runs = path.join(omgDir, "playtest");
  const runsInfo = await lstat(runs).catch(() => undefined);
  if (runsInfo) {
    if (runsInfo.isSymbolicLink() || !runsInfo.isDirectory()) throw new EngineError("invalid_input", ".ohmygame/playtest must be a folder inside the project.");
  } else if (create) {
    await mkdir(runs);
  } else {
    return runs;
  }
  const runsReal = await realpath(runs);
  if (!isWithinPath(rootReal, runsReal)) throw new EngineError("invalid_input", ".ohmygame/playtest must stay inside the project.");
  return runsReal;
}

/** Keeps the latest completed runs' screenshots only, never counting or deleting active runs or symlinks. */
async function prune(runs: string): Promise<void> {
  const names = (await readdir(runs).catch(() => [] as string[])).filter((name) => FOLDER.test(name)).sort();
  const inactive = names.filter((name) => !activeRuns.has(path.resolve(runs, name)));
  const excess = inactive.length - KEEP_RUNS;
  if (excess <= 0) return;
  for (const name of inactive.slice(0, excess)) {
    const target = path.resolve(runs, name);
    const info = await lstat(target).catch(() => undefined);
    if (!info || info.isSymbolicLink() || !info.isDirectory()) continue;
    await rm(target, { recursive: true, force: true });
  }
}

export interface Playtest extends Partial<PlayReport> {
  /** When it started. */
  at: string;
  folder: string;
  screenshots: string[];
  /** No report: cancelled, still running, or from before reports were kept. */
  incomplete?: boolean;
}

/** True when `folder` is a real run folder and its fixed recording.webm is a regular file with a WebM header. */
async function hasRecording(folder: string): Promise<boolean> {
  const folderInfo = await lstat(folder).catch(() => undefined);
  if (!folderInfo || folderInfo.isSymbolicLink() || !folderInfo.isDirectory()) return false;
  const video = path.join(folder, VIDEO);
  const videoInfo = await lstat(video).catch(() => undefined);
  if (!videoInfo || videoInfo.isSymbolicLink() || !videoInfo.isFile() || videoInfo.size < VIDEO_MAGIC.length) return false;
  const handle = await open(video, "r").catch(() => undefined);
  if (!handle) return false;
  try {
    const header = Buffer.alloc(VIDEO_MAGIC.length);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    return bytesRead === header.length && header.equals(VIDEO_MAGIC);
  } catch {
    return false;
  } finally {
    await handle.close().catch(() => {});
  }
}

async function readPlaytestReport(folder: string): Promise<(PlayReport & { version?: number }) | undefined> {
  return readFile(path.join(folder, REPORT), "utf8")
    .then((text) => JSON.parse(text) as PlayReport & { version?: number })
    .catch(() => undefined);
}

function playtestFromReport(folder: string, at: string, report: PlayReport): Playtest {
  const rawState = report.state as { truncated?: boolean; file?: string; bytes?: number } | undefined;
  const resolvedState =
    rawState && typeof rawState === "object" && rawState.truncated === true && rawState.file === STATE_FILE
      ? { ...rawState, file: path.join(folder, STATE_FILE) }
      : report.state;
  return {
    ...report,
    ...(resolvedState !== undefined ? { state: resolvedState } : {}),
    at,
    folder,
    screenshots: report.screenshots.map((file) => path.join(folder, file)),
    ...(typeof report.video === "string" && report.video ? { video: path.join(folder, report.video) } : {}),
  };
}

async function loadPlaytest(runs: string, name: string): Promise<Playtest> {
  const folder = path.join(runs, name);
  const at = name.replace(FOLDER, "$1:$2:$3.$4Z");
  const saved = await readPlaytestReport(folder);
  if (saved?.version === 1) {
    const { version: _version, ...report } = saved;
    return playtestFromReport(folder, at, report);
  }
  const shots = sortPlaytestShots(await readdir(folder).catch(() => [] as string[]));
  return { at, folder, screenshots: shots.map((file) => path.join(folder, file)), incomplete: true };
}

/** The kept playtests of a project, newest first. `recorded` keeps only runs with a real recording.webm, scanning the retained ten before `limit`. */
export async function listPlaytests(root: string, limit = KEEP_RUNS, recorded = false): Promise<Playtest[]> {
  const runs = await safePlaytestDir(root, false).catch(() => undefined);
  if (!runs) return [];
  const names = (await readdir(runs).catch(() => [] as string[])).filter((name) => FOLDER.test(name)).sort().reverse();
  if (!recorded) {
    return Promise.all(names.slice(0, limit).map((name) => loadPlaytest(runs, name)));
  }
  const playtests: Playtest[] = [];
  for (const name of names.slice(0, KEEP_RUNS)) {
    if (playtests.length >= limit) break;
    const folder = path.join(runs, name);
    if (!(await hasRecording(folder))) continue;
    const saved = await readPlaytestReport(folder);
    if (saved?.version !== 1 || saved.video !== VIDEO) continue;
    const { version: _version, ...report } = saved;
    playtests.push(playtestFromReport(folder, name.replace(FOLDER, "$1:$2:$3.$4Z"), report));
  }
  return playtests;
}

/** How Chromium reports an in-flight request dropped when its page navigates away. */
const LEFT_PAGE_ERRORS = new Set(["net::ERR_FAILED", "net::ERR_ABORTED"]);

function normalizeNavUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    parsed.hash = "";
    return parsed.href;
  } catch {
    return raw.split("#", 1)[0]!;
  }
}

/**
 * Tracks main-frame cross-document navigations on a page so requests started on an earlier document that get
 * aborted with `net::ERR_FAILED` or `net::ERR_ABORTED` during a redirect, reload, or navigation aren't falsely
 * reported as failed loads, while same-document history updates (`pushState`/hash), failed or non-committing
 * navigations, and failures on the current page still report.
 */
export function trackPageNavigations(page: Pick<Page, "mainFrame" | "on">): (request: Request, reason: string) => boolean {
  let committedLoad = 0;
  let nextLoad = 0;
  let pendingNav: { request: Request; load: number; url?: string } | undefined;
  const startedAt = new WeakMap<Request, number>();
  const effectiveLoad = () => pendingNav?.load ?? committedLoad;
  const isMainNavigation = (request: Request) => request.isNavigationRequest() && request.frame() === page.mainFrame();
  page.on("request", (request) => {
    if (isMainNavigation(request)) {
      nextLoad += 1;
      pendingNav = {
        request,
        load: nextLoad,
        url: typeof request.url === "function" ? normalizeNavUrl(request.url()) : undefined,
      };
    }
    startedAt.set(request, effectiveLoad());
  });
  page.on("response", (response) => {
    if (!pendingNav || response.request() !== pendingNav.request) return;
    const status = response.status();
    const disposition = response.headers()["content-disposition"] ?? "";
    if (status === 204 || status === 205 || /^\s*attachment\b/i.test(disposition)) pendingNav = undefined;
  });
  page.on("framenavigated", (frame) => {
    if (frame !== page.mainFrame() || !pendingNav) return;
    if (pendingNav.url !== undefined && typeof frame.url === "function" && normalizeNavUrl(frame.url()) !== pendingNav.url) return;
    nextLoad += 1;
    committedLoad = nextLoad;
    pendingNav = undefined;
  });
  return (request, reason) => {
    const started = startedAt.get(request);
    if (pendingNav && request === pendingNav.request) {
      pendingNav = undefined;
      return false;
    }
    return LEFT_PAGE_ERRORS.has(reason) && started !== undefined && started < effectiveLoad();
  };
}

/** Run folders are named by their start time, with the time's colons and dot made dashes (and an optional uniqueness suffix). */
const FOLDER = /^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z(?:-[a-z0-9]+)?$/;
