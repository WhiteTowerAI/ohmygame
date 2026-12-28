// Persistent, live-watchable interactive playtest sessions (`omg play start|act|observe|control|stop`).
// Reuses OhMyGame's Playwright browser + CDP screencast pipeline and brings dsh's live control discipline:
// two-phase submit/prepare operation signals, a held-input ledger for atomic key release, human takeover/nudge,
// live MJPEG streaming isolated from model context, and archival into `.ohmygame/playtest/<run>/report.json`.
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import path from "node:path";
import type {
  PlaytestOpEvent,
  PlaytestSessionEvent,
  PlaytestSessionStatus,
  PlaytestSessionSummary,
  PlaytestThoughtEvent,
  PlaytestTimelineEntry,
} from "@omg/protocol";
import type { Browser, CDPSession, Page } from "playwright-core";
import { EngineError } from "../core/errors.ts";
import { closeBrowser, launchBrowser, withTimeout } from "./browser.ts";
import {
  activeRuns,
  allocateRunFolder,
  clipLine,
  isConsoleError,
  keyName,
  MAX_REPORT_LINES,
  MAX_STATE_BYTES,
  type PlayReport,
  prune,
  READ_TIMEOUT_MS,
  REPORT,
  safePlaytestDir,
  SHOT_JPEG_QUALITY,
  STATE_FILE,
  StepError,
  trackPageNavigations,
  VIDEO,
  whyNotClickable,
} from "./play.ts";
import { record, type Recording } from "./record.ts";

export interface InteractiveElementSummary {
  tag: string;
  text: string;
  selector: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export const INTERACTIVE_STEP_HELP =
  "Steps: `wait <ms>` or `wait <selector>`, `press <key>[+<key>]`, `hold <key>[+<key>] <ms>`, `key_down <key>`, `key_up <key>`, `click <x> <y>` or `click <selector>` or `click @<elementId>`, `move <x> <y>`, `move_rel <dx> <dy> [steps]`, `drag <x1> <y1> <x2> <y2>`, `type <text>`, `expect visible|focused|text ...`, `shot`.";

const MAX_ACTIVE_SESSIONS = 2;
const MAX_BATCH_WAIT_MS = 20_000;
const MAX_UNTIL_MS = 10_000;
const DRIFT_TOLERANCE_PX = 24;
const WAIT_FOR_MS = 10_000;
export const IDLE_TIMEOUT_MS = 3 * 60_000;
const STREAM_QUALITY = 75;
export const STREAM_BOUNDARY = "omgframe";
export const PREPARE_GLIDE_MS = 150;
export const MAX_TIMELINE_ENTRIES = 120;
export const MAX_SHOTS_KEPT = 60;

export const clamp01 = (value: number) => Math.max(0, Math.min(1, value));

export function writeMjpegFrame(response: ServerResponse, buf: Buffer): boolean {
  try {
    response.write(`--${STREAM_BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${buf.length}\r\n\r\n`);
    response.write(buf);
    response.write("\r\n");
    return true;
  } catch {
    return false;
  }
}

export type InteractiveStep =
  | { kind: "wait"; ms: number; raw: string }
  | { kind: "waitFor"; selector: string; raw: string }
  | { kind: "press"; keys: string[]; raw: string }
  | { kind: "hold"; keys: string[]; ms: number; raw: string }
  | { kind: "keyDown"; key: string; raw: string }
  | { kind: "keyUp"; key: string; raw: string }
  | { kind: "click"; x: number; y: number; raw: string }
  | { kind: "clickSelector"; selector: string; raw: string }
  | { kind: "clickElement"; elementId: number; raw: string }
  | { kind: "move"; x: number; y: number; raw: string }
  | { kind: "moveRel"; dx: number; dy: number; steps: number; raw: string }
  | { kind: "drag"; x1: number; y1: number; x2: number; y2: number; raw: string }
  | { kind: "type"; text: string; raw: string }
  | { kind: "expectVisible"; selector: string; raw: string }
  | { kind: "expectFocused"; selector: string; raw: string }
  | { kind: "expectText"; selector: string; text: string; raw: string }
  | { kind: "shot"; raw: string };

/** Parses interactive playtest steps, validating coordinates and total wait budget up front. */
export function parseInteractiveSteps(steps: string[]): InteractiveStep[] {
  const parsed: InteractiveStep[] = [];
  let waited = 0;
  const fail = (step: string, why: string): never => {
    throw new EngineError("invalid_input", `Step "${step}": ${why}. ${INTERACTIVE_STEP_HELP}`);
  };
  const ms = (step: string, value: string | undefined) => {
    const number = Number(value);
    if (!value || !Number.isFinite(number) || number < 0) return fail(step, "needs a time in milliseconds");
    waited += number;
    return number;
  };
  const coord = (step: string, raw: string | undefined, label: string) => {
    const number = Number(raw);
    if (raw === undefined || !Number.isFinite(number)) return fail(step, `needs a finite ${label}`);
    return number;
  };
  for (const rawStep of steps) {
    const text = rawStep.trim();
    const [verb = "", ...rest] = text.split(/\s+/);
    switch (verb.toLowerCase()) {
      case "wait":
        if (rest.length && !/^\d+(\.\d+)?$/.test(rest[0]!)) parsed.push({ kind: "waitFor", selector: rest.join(" "), raw: text });
        else parsed.push({ kind: "wait", ms: ms(text, rest[0]), raw: text });
        break;
      case "press":
        if (!rest[0]) fail(text, "needs a key");
        parsed.push({ kind: "press", keys: rest[0]!.split("+").map(keyName), raw: text });
        break;
      case "hold":
        if (!rest[0]) fail(text, "needs a key and a time");
        parsed.push({ kind: "hold", keys: rest[0]!.split("+").map(keyName), ms: ms(text, rest[1]), raw: text });
        break;
      case "key_down":
      case "keydown":
        if (!rest[0]) fail(text, "needs a key");
        parsed.push({ kind: "keyDown", key: keyName(rest[0]!), raw: text });
        break;
      case "key_up":
      case "keyup":
        if (!rest[0]) fail(text, "needs a key");
        parsed.push({ kind: "keyUp", key: keyName(rest[0]!), raw: text });
        break;
      case "click": {
        if (rest.length === 1 && /^@\d+$/.test(rest[0]!)) {
          parsed.push({ kind: "clickElement", elementId: Number(rest[0]!.slice(1)), raw: text });
          break;
        }
        const [x, y] = rest.map(Number);
        if (rest.length === 2 && Number.isFinite(x) && Number.isFinite(y)) parsed.push({ kind: "click", x: x!, y: y!, raw: text });
        else if (rest.length) parsed.push({ kind: "clickSelector", selector: rest.join(" "), raw: text });
        else fail(text, "needs x y, @id, or a selector");
        break;
      }
      case "move":
        if (rest.length !== 2) fail(text, "needs x y");
        parsed.push({ kind: "move", x: coord(text, rest[0], "x"), y: coord(text, rest[1], "y"), raw: text });
        break;
      case "move_rel":
      case "moverel": {
        if (rest.length < 2 || rest.length > 3) fail(text, "needs dx dy [steps]");
        const dx = coord(text, rest[0], "dx");
        const dy = coord(text, rest[1], "dy");
        const stepCount = rest[2] !== undefined ? Math.max(1, Math.min(30, Math.round(coord(text, rest[2], "steps")))) : 6;
        parsed.push({ kind: "moveRel", dx, dy, steps: stepCount, raw: text });
        break;
      }
      case "drag":
        if (rest.length !== 4) fail(text, "needs x1 y1 x2 y2");
        parsed.push({
          kind: "drag",
          x1: coord(text, rest[0], "x1"),
          y1: coord(text, rest[1], "y1"),
          x2: coord(text, rest[2], "x2"),
          y2: coord(text, rest[3], "y2"),
          raw: text,
        });
        break;
      case "type":
        parsed.push({ kind: "type", text: text.slice(4).trimStart(), raw: text });
        break;
      case "expect": {
        const sub = (rest[0] ?? "").toLowerCase();
        if (sub === "visible") {
          const selector = rest.slice(1).join(" ").trim();
          if (!selector) fail(text, "expect visible needs a selector");
          parsed.push({ kind: "expectVisible", selector, raw: text });
        } else if (sub === "focused") {
          const selector = rest.slice(1).join(" ").trim();
          if (!selector) fail(text, "expect focused needs a selector");
          parsed.push({ kind: "expectFocused", selector, raw: text });
        } else if (sub === "text") {
          const selector = rest[1]?.trim() ?? "";
          const expected = rest.slice(2).join(" ").trim();
          if (!selector || !expected) fail(text, "expect text needs a selector and expected text");
          parsed.push({ kind: "expectText", selector, text: expected, raw: text });
        } else {
          fail(text, `unknown expect check "${rest[0] ?? ""}" (use visible, focused, or text)`);
        }
        break;
      }
      case "shot":
        parsed.push({ kind: "shot", raw: text });
        break;
      default:
        fail(text, `unknown step ${verb}`);
    }
  }
  if (waited > MAX_BATCH_WAIT_MS) {
    throw new EngineError("invalid_input", `One interactive act batch may wait/hold at most ${MAX_BATCH_WAIT_MS / 1000} seconds (got ${waited / 1000}s). Split long sequences across multiple acts so the player can observe and guide.`);
  }
  return parsed;
}

// Optional game clock pause hook (`--think-pause`): dormant unless toggled on, freezes rAF and virtualizes
// `performance.now()` between AI acts so action games do not kill the player while the model thinks.
const THINK_PAUSE_SCRIPT = `(() => {
  if (window !== window.top || window.__omgPlayClock) return;
  let paused = false;
  let pausedAt = 0;
  let offset = 0;
  let nextId = 1;
  const nativeRaf = window.requestAnimationFrame.bind(window);
  const nativeCancelRaf = window.cancelAnimationFrame.bind(window);
  const nativePerfNow = performance.now.bind(performance);
  const pending = new Map();
  const realIds = new Map();

  const virtualNow = () => (paused ? pausedAt : nativePerfNow()) - offset;

  Object.defineProperty(performance, "now", {
    configurable: true,
    value: () => virtualNow(),
  });

  window.requestAnimationFrame = (callback) => {
    const id = nextId++;
    if (paused) {
      pending.set(id, callback);
      return id;
    }
    const real = nativeRaf(() => {
      realIds.delete(id);
      if (paused) {
        pending.set(id, callback);
        return;
      }
      callback(virtualNow());
    });
    realIds.set(id, real);
    return id;
  };

  window.cancelAnimationFrame = (id) => {
    pending.delete(id);
    const real = realIds.get(id);
    if (real !== undefined) {
      realIds.delete(id);
      nativeCancelRaf(real);
    }
  };

  window.__omgPlayClock = {
    setPaused(next) {
      const want = Boolean(next);
      if (want === paused) return paused;
      if (want) {
        paused = true;
        pausedAt = nativePerfNow();
      } else {
        offset += nativePerfNow() - pausedAt;
        paused = false;
        const queued = [...pending.entries()];
        pending.clear();
        for (const [id, callback] of queued) {
          const real = nativeRaf(() => {
            realIds.delete(id);
            if (paused) {
              pending.set(id, callback);
              return;
            }
            callback(virtualNow());
          });
          realIds.set(id, real);
        }
      }
      return paused;
    },
    isPaused: () => paused,
  };
})();`;

export interface PlaySessionStartOptions {
  root: string;
  url: string;
  width: number;
  height: number;
  settleMs: number;
  goal?: string;
  record?: boolean;
  audio?: boolean;
  thinkPause?: boolean;
}

/** Conditional micro-loop stop criteria (`dsh` micro-program pattern inside `playtest_act`). */
export interface ActUntilCondition {
  /** Maximum total duration in milliseconds (default 3000, max 10000). */
  maxMs?: number;
  /** Pause between repeated bursts in milliseconds (default 80). */
  intervalMs?: number;
  /** Stop as soon as this CSS selector becomes visible. */
  selectorVisible?: string;
  /** Stop as soon as this CSS selector becomes hidden or disappears. */
  selectorHidden?: string;
  /** Stop as soon as `window.__OHMYGAME_PLAYTEST__` JSON snapshot changes from its value at loop start. */
  stateChanged?: boolean;
  /** Stop as soon as `selector`'s text includes `text`. */
  textContains?: { selector: string; text: string };
}

export interface NumberedElement extends InteractiveElementSummary {
  id: number;
}

export interface PlaySessionObservation {
  sessionId: string;
  status: PlaytestSessionStatus;
  url: string;
  title: string;
  width: number;
  height: number;
  screenshot?: string;
  elements: NumberedElement[];
  /** Compact `dsh`-style diff lines (`+id`, `~id`, `-id`) since the previous observation, or full list on first observation. */
  elementsDiff: string[];
  /** True when `elementsDiff` is an incremental diff rather than the full initial tree. */
  elementsIsDiff: boolean;
  newErrors: string[];
  newConsole: string[];
  newFailedRequests: string[];
  totalErrors: number;
  state?: unknown;
  nudges: string[];
  stoppedAt?: string;
  untilMatched?: boolean;
  iterations?: number;
  stepsExecuted: number;
  thinkPause: boolean;
}

export interface HumanInputPayload {
  kind: "click" | "drag" | "mousedown" | "mouseup" | "mousemove" | "wheel" | "keydown" | "keyup";
  /** Normalized 0..1 viewport coordinate. */
  x?: number;
  y?: number;
  /** Normalized 0..1 destination coordinate for atomic `drag`. */
  toX?: number;
  toY?: number;
  button?: "left" | "middle" | "right";
  key?: string;
  deltaY?: number;
  /** True when a pointer button is held during `mousemove` (drag). */
  dragging?: boolean;
}

export interface PlaySessionHooks {
  publishSession(event: PlaytestSessionEvent): void;
  publishOp(event: PlaytestOpEvent): void;
  publishThought(event: PlaytestThoughtEvent): void;
  activity(): void;
}

/** Common surface shared by Web (`PlaySession`) and Native OS Window (`NativeWindowSession`) live playtests. */
export interface LivePlaytestSession {
  readonly id: string;
  readonly root: string;
  readonly url: string;
  readonly appId?: string;
  readonly width: number;
  readonly height: number;
  readonly status: PlaytestSessionStatus;
  readonly stopped: boolean;
  summary(): PlaytestSessionSummary;
  attachStream(response: ServerResponse): void;
  observe(options?: { shot?: boolean; fullElements?: boolean }): Promise<PlaySessionObservation>;
  act(options: { thought?: string; steps: InteractiveStep[]; until?: ActUntilCondition; captureShot?: boolean; fullElements?: boolean }): Promise<PlaySessionObservation>;
  pause(reason?: string): Promise<PlaytestSessionSummary>;
  resume(): Promise<PlaytestSessionSummary>;
  takeover(): Promise<PlaytestSessionSummary>;
  handback(note?: string): Promise<PlaytestSessionSummary>;
  nudge(text: string): PlaytestSessionSummary;
  mark(text?: string): Promise<{ summary: PlaytestSessionSummary; screenshot: string }>;
  setThinkPause(enabled: boolean): Promise<PlaytestSessionSummary>;
  humanInput(input: HumanInputPayload): Promise<void>;
  releaseAll(): Promise<void>;
  stop(note?: string): Promise<PlayReport>;
}

export class PlaySession implements LivePlaytestSession {
  readonly id: string;
  readonly root: string;
  readonly url: string;
  readonly width: number;
  readonly height: number;
  readonly goal?: string;
  readonly startedAt: string;
  readonly #folder: string;
  readonly #runsDir: string;
  readonly #activeKey: string;
  readonly #browser: Browser;
  readonly #page: Page;
  readonly #hooks: PlaySessionHooks;
  readonly #recording?: Recording;
  readonly #cdp?: CDPSession;
  readonly #report: PlayReport;
  readonly #timeline: PlaytestTimelineEntry[] = [];
  readonly #pendingNudges: string[] = [];
  readonly #heldKeys = new Set<string>();
  readonly #heldButtons = new Set<"left" | "middle" | "right">();
  readonly #viewers = new Set<ServerResponse>();
  #status: PlaytestSessionStatus = "thinking";
  #thinkPause: boolean;
  #stepsExecuted = 0;
  #pointer: { x: number; y: number } | undefined;
  #pointerPx: { x: number; y: number } = { x: 0, y: 0 };
  #elementNextId = 1;
  #elementIds = new Map<string, number>();
  #lastElements = new Map<number, NumberedElement>();
  #hasObservedElements = false;
  #timelineSeq = 0;
  #shotSeq = 0;
  #lastReadErrorCount = 0;
  #lastReadConsoleCount = 0;
  #lastReadFailedCount = 0;
  #latestFrame: Buffer | undefined;
  #latestFrameBase64: string | undefined;
  #screencastActive = false;
  #closingBrowser: Promise<void> | undefined;
  #stopped = false;
  #disconnected = false;
  #interruptSeq = 0;
  #busy: Promise<void> = Promise.resolve();
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #onStopped: () => void;

  private constructor(params: {
    id: string;
    root: string;
    url: string;
    width: number;
    height: number;
    goal?: string;
    startedAt: string;
    folder: string;
    runsDir: string;
    activeKey: string;
    browser: Browser;
    page: Page;
    recording?: Recording;
    cdp?: CDPSession;
    report: PlayReport;
    thinkPause: boolean;
    hooks: PlaySessionHooks;
    onStopped: () => void;
  }) {
    this.id = params.id;
    this.root = params.root;
    this.url = params.url;
    this.width = params.width;
    this.height = params.height;
    this.goal = params.goal;
    this.startedAt = params.startedAt;
    this.#folder = params.folder;
    this.#runsDir = params.runsDir;
    this.#activeKey = params.activeKey;
    this.#browser = params.browser;
    this.#page = params.page;
    this.#recording = params.recording;
    this.#cdp = params.cdp;
    this.#report = params.report;
    this.#thinkPause = params.thinkPause;
    this.#hooks = params.hooks;
    this.#onStopped = params.onStopped;
    this.#armIdle();
  }

  static async create(options: PlaySessionStartOptions, hooks: PlaySessionHooks, onStopped: () => void): Promise<PlaySession> {
    const runs = await safePlaytestDir(options.root, true);
    const folder = await allocateRunFolder(runs);
    const activeKey = path.resolve(folder);
    activeRuns.add(activeKey);

    const report: PlayReport = {
      title: "",
      screenshots: [],
      errors: [],
      console: [],
      failedRequests: [],
    };
    let browser: Browser | undefined;
    let cdp: CDPSession | undefined;
    let instance: PlaySession | undefined;
    try {
      await prune(runs);
      browser = await launchBrowser("chromium");
      const context = await browser.newContext({ viewport: { width: options.width, height: options.height } });
      const page = await context.newPage();
      await page.addInitScript("window.__omgPlaytest = true");
      await page.addInitScript(THINK_PAUSE_SCRIPT);

      const parsedUrl = new URL(options.url);
      const origin = parsedUrl.origin;
      const local = (address: string) => (address.startsWith(origin) ? address.slice(origin.length) : address);
      const pushFailed = (entry: string) => {
        if (report.failedRequests.length < MAX_REPORT_LINES) report.failedRequests.push(clipLine(entry));
      };
      page.on("pageerror", (error) => {
        if (report.errors.length < MAX_REPORT_LINES) report.errors.push(clipLine(error.message));
      });
      page.on("crash", () => {
        if (report.errors.length < MAX_REPORT_LINES) report.errors.push("page crashed");
      });
      page.on("console", (message) => {
        if (message.text().startsWith("Failed to load resource")) return;
        if (message.text().includes("GL Driver Message") && message.text().includes("ReadPixels")) return;
        if (message.type() === "error" || message.type() === "warning") {
          const entry = clipLine(`${message.type()}: ${message.text()}`);
          if (report.console.length < MAX_REPORT_LINES) report.console.push(entry);
          else if (message.type() === "error") {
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
        if (isNavCancelled(request, reason)) return;
        if (reason === "net::ERR_ABORTED" || reason === "cancelled" || reason === "Load request cancelled") return;
        pushFailed(`${request.method()} ${local(request.url())}: ${reason}`);
      });
      page.on("response", (response) => {
        if (response.status() >= 400 && new URL(response.url()).pathname !== "/favicon.ico") {
          pushFailed(`${response.request().method()} ${local(response.url())}: HTTP ${response.status()}`);
        }
      });

      let latestFrameBase64: string | undefined;
      const onScreencastFrame = (base64: string) => {
        latestFrameBase64 = base64;
        if (instance) instance.#pushFrame(base64);
      };

      const recording = options.record
        ? await record(browser, page, { width: options.width, height: options.height, audio: options.audio, onFrame: onScreencastFrame })
        : undefined;

      if (!recording) {
        cdp = await context.newCDPSession(page);
        cdp.on("Page.screencastFrame", (frame: { data: string; sessionId: number }) => {
          void cdp?.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => {});
          onScreencastFrame(frame.data);
        });
      }

      await page.goto(parsedUrl.href, { waitUntil: "load", timeout: 30_000 });
      if (options.settleMs > 0) await page.waitForTimeout(options.settleMs);
      report.title = clipLine(await withTimeout(page.title(), READ_TIMEOUT_MS, "reading page title").catch(() => ""));

      const id = `ps_${randomBytes(6).toString("hex")}`;
      instance = new PlaySession({
        id,
        root: options.root,
        url: parsedUrl.href,
        width: options.width,
        height: options.height,
        goal: options.goal?.trim() || undefined,
        startedAt: new Date().toISOString(),
        folder,
        runsDir: runs,
        activeKey,
        browser,
        page,
        recording,
        cdp,
        report,
        thinkPause: options.thinkPause === true,
        hooks,
        onStopped,
      });

      if (latestFrameBase64) instance.#pushFrame(latestFrameBase64);

      browser.on("disconnected", () => {
        if (instance && !instance.#closingBrowser && !instance.#stopped) {
          instance.#disconnected = true;
          if (report.errors.length < MAX_REPORT_LINES) report.errors.push("browser disconnected unexpectedly");
          void instance.stop("Browser disconnected unexpectedly").catch(() => {});
        }
      });

      if (instance.#thinkPause) await instance.#setClockPaused(true);
      return instance;
    } catch (cause) {
      if (cdp) await cdp.send("Page.stopScreencast").catch(() => {});
      if (browser) await closeBrowser(browser).catch(() => {});
      await prune(runs).catch(() => {});
      activeRuns.delete(activeKey);
      if (cause instanceof EngineError) throw cause;
      throw new EngineError("failed", `Could not start live playtest: ${cause instanceof Error ? cause.message.split("\n")[0] : String(cause)}`);
    }
  }

  get status(): PlaytestSessionStatus {
    return this.#status;
  }

  get stopped(): boolean {
    return this.#stopped;
  }

  summary(): PlaytestSessionSummary {
    return {
      sessionId: this.id,
      project: this.root,
      url: this.url,
      title: this.#report.title,
      ...(this.goal ? { goal: this.goal } : {}),
      width: this.width,
      height: this.height,
      status: this.#status,
      thinkPause: this.#thinkPause,
      recording: Boolean(this.#recording),
      startedAt: this.startedAt,
      stepsExecuted: this.#stepsExecuted,
      errorCount: this.#report.errors.length + this.#report.failedRequests.length + this.#report.console.filter(isConsoleError).length,
      heldKeys: [...this.#heldKeys],
      ...(this.#pointer ? { pointer: { ...this.#pointer } } : {}),
      timeline: this.#timeline.slice(-50),
    };
  }

  /** Attaches a live MJPEG HTTP response (`GET /v1/play-stream?session=<id>`). Frames stay viewer-only, never entering model context. */
  attachStream(response: ServerResponse): void {
    if (this.#stopped) {
      response.writeHead(410, { "content-type": "text/plain; charset=utf-8" });
      response.end("Playtest session ended");
      return;
    }
    this.#touch();
    response.writeHead(200, {
      "content-type": `multipart/x-mixed-replace; boundary=${STREAM_BOUNDARY}`,
      "cache-control": "no-store, no-cache, must-revalidate",
      pragma: "no-cache",
      connection: "keep-alive",
      "x-content-type-options": "nosniff",
    });
    this.#viewers.add(response);
    this.#syncScreencast();
    const detach = () => {
      this.#viewers.delete(response);
      this.#syncScreencast();
    };
    response.on("close", detach);
    response.on("error", detach);

    const buf = this.#ensureFrameBuffer();
    if (buf) {
      this.#writeMjpegFrame(response, buf);
    } else if (!this.#page.isClosed()) {
      void this.#page
        .screenshot({ type: "jpeg", quality: STREAM_QUALITY })
        .then((shot) => {
          if (this.#stopped || !this.#viewers.has(response)) return;
          this.#latestFrame = shot;
          this.#writeMjpegFrame(response, shot);
        })
        .catch(() => {});
    }
  }

  /** Captures a fresh observation (screenshot + delta logs + element tree diff + game state + pending user nudges). */
  async observe(options: { shot?: boolean; fullElements?: boolean } = {}): Promise<PlaySessionObservation> {
    this.#assertOpen();
    this.#touch();
    return this.#enqueue(async () => {
      this.#assertOpen();
      const screenshot = options.shot !== false ? await this.#captureShot() : undefined;
      return this.#buildObservation(screenshot, undefined, { fullElements: options.fullElements });
    });
  }

  /** Executes a short burst of actions (or conditional `until` micro-loop) with live AI thought narration and two-phase submit/prepare signals. */
  async act(options: { thought?: string; steps: InteractiveStep[]; until?: ActUntilCondition; captureShot?: boolean; fullElements?: boolean }): Promise<PlaySessionObservation> {
    this.#assertOpen();
    this.#touch();
    return this.#enqueue(async () => {
      this.#assertOpen();
      if (options.thought?.trim()) this.#appendTimeline("thought", options.thought.trim());

      if (this.#status === "paused" || this.#status === "takeover") {
        const screenshot = options.captureShot !== false ? await this.#captureShot() : undefined;
        return this.#buildObservation(screenshot, `Session is ${this.#status}; no input was sent.`, { fullElements: options.fullElements });
      }

      const token = this.#interruptSeq;
      this.#status = "playing";
      this.#emitSession();
      if (this.#thinkPause) await this.#setClockPaused(false);

      let stoppedAt: string | undefined;
      let untilMatched: boolean | undefined;
      let iterations = 0;
      const until = options.until;
      const deadline = until ? Date.now() + Math.max(100, Math.min(MAX_UNTIL_MS, until.maxMs ?? 3_000)) : 0;
      const intervalMs = until ? Math.max(20, Math.min(1_000, until.intervalMs ?? 80)) : 0;
      const baselineStateJson = until?.stateChanged ? JSON.stringify(await this.#readGameState()) : undefined;

      try {
        do {
          iterations += 1;
          for (const [index, step] of options.steps.entries()) {
            if (this.#stopped || this.#interruptSeq !== token) {
              stoppedAt = `interrupted before step ${index + 1} (${this.#status})`;
              break;
            }
            try {
              await this.#runInteractiveStep(step, token);
              this.#stepsExecuted += 1;
            } catch (cause) {
              if (this.#stopped || this.#interruptSeq !== token) {
                stoppedAt = `interrupted during step ${index + 1} (${this.#status})`;
                break;
              }
              if (!(cause instanceof StepError)) throw cause;
              stoppedAt = `step ${index + 1} of ${options.steps.length}: ${cause.message}`;
              break;
            }
          }
          if (stoppedAt || !until || this.#stopped || this.#interruptSeq !== token) break;
          if (await this.#checkUntil(until, baselineStateJson)) {
            untilMatched = true;
            break;
          }
          if (Date.now() >= deadline) {
            untilMatched = false;
            break;
          }
          await this.#waitInterruptible(Math.min(intervalMs, Math.max(1, deadline - Date.now())), token);
        } while (!this.#stopped && this.#interruptSeq === token && Date.now() < deadline);
      } finally {
        if (!this.#stopped && this.#status === "playing") {
          this.#status = "thinking";
          this.#emitSession();
        }
        if (!this.#stopped && this.#thinkPause && this.#status === "thinking") {
          await this.#setClockPaused(true);
        }
        this.#emitOp("done", "batch");
      }

      const wantShot = options.captureShot !== false || this.#report.errors.length > this.#lastReadErrorCount;
      const screenshot = !this.#stopped && wantShot ? await this.#captureShot() : undefined;
      return this.#buildObservation(screenshot, stoppedAt, {
        fullElements: options.fullElements,
        ...(until ? { untilMatched: untilMatched ?? false, iterations } : {}),
      });
    });
  }

  /** Pauses AI execution and releases all held keys immediately. */
  async pause(reason?: string): Promise<PlaytestSessionSummary> {
    this.#assertOpen();
    this.#touch();
    this.#interruptSeq += 1;
    await this.releaseAll();
    if (this.#status !== "paused") {
      this.#status = "paused";
      if (reason) this.#appendTimeline("system", reason);
      this.#emitSession();
    }
    return this.summary();
  }

  /** Resumes from pause back to AI thinking mode. */
  async resume(): Promise<PlaytestSessionSummary> {
    this.#assertOpen();
    this.#touch();
    if (this.#status === "paused") {
      this.#status = "thinking";
      this.#emitSession();
    }
    return this.summary();
  }

  /** Hands live control of the playtest page to the human user, releasing all AI-held inputs and unpausing the game clock. */
  async takeover(): Promise<PlaytestSessionSummary> {
    this.#assertOpen();
    this.#touch();
    if (this.#status === "takeover") return this.summary();
    this.#interruptSeq += 1;
    await this.releaseAll();
    if (this.#thinkPause) await this.#setClockPaused(false);
    this.#status = "takeover";
    this.#appendTimeline("system", "Player took control of the game.");
    this.#emitSession();
    return this.summary();
  }

  /** Returns control from the human player back to the AI, releasing any held keys and notifying the AI via a nudge. */
  async handback(note?: string): Promise<PlaytestSessionSummary> {
    this.#assertOpen();
    this.#touch();
    await this.releaseAll();
    this.#status = "thinking";
    if (this.#thinkPause) await this.#setClockPaused(true);
    const message = note?.trim() ? `Player handed control back: ${note.trim()}` : "Player handed control back after playing manually; observe the new state before acting.";
    this.#pendingNudges.push(message);
    this.#appendTimeline("system", message);
    this.#emitSession();
    return this.summary();
  }

  /** Queues a live user instruction that will be delivered to the AI on its very next act or observe call. */
  nudge(text: string): PlaytestSessionSummary {
    this.#assertOpen();
    this.#touch();
    const cleaned = text.trim();
    if (!cleaned) throw new EngineError("invalid_input", "Nudge text cannot be empty.");
    this.#pendingNudges.push(cleaned);
    this.#appendTimeline("nudge", cleaned);
    return this.summary();
  }

  /** Captures an immediate marked screenshot + optional note onto the timeline. */
  async mark(text?: string): Promise<{ summary: PlaytestSessionSummary; screenshot: string }> {
    this.#assertOpen();
    this.#touch();
    const screenshot = await this.#captureShot();
    this.#appendTimeline("mark", text?.trim() || "Marked moment for review", screenshot);
    return { summary: this.summary(), screenshot };
  }

  /** Toggles optional think-pause mode live. */
  async setThinkPause(enabled: boolean): Promise<PlaytestSessionSummary> {
    this.#assertOpen();
    this.#touch();
    this.#thinkPause = enabled;
    await this.#setClockPaused(enabled && this.#status === "thinking");
    this.#emitSession();
    return this.summary();
  }

  /** Forwards direct human pointer/keyboard input into the live game page while in `takeover` mode. */
  async humanInput(input: HumanInputPayload): Promise<void> {
    this.#assertOpen();
    if (this.#status !== "takeover") {
      throw new EngineError("invalid_input", "Direct input is only accepted while in takeover mode.");
    }
    this.#touch();
    const px = input.x !== undefined ? clamp01(input.x) * this.width : undefined;
    const py = input.y !== undefined ? clamp01(input.y) * this.height : undefined;
    const button = input.button ?? "left";
    switch (input.kind) {
      case "mousemove":
        if (px !== undefined && py !== undefined) {
          this.#pointer = { x: clamp01(input.x!), y: clamp01(input.y!) };
          await this.#page.mouse.move(px, py).catch(() => {});
        }
        break;
      case "mousedown":
        if (px !== undefined && py !== undefined) {
          this.#pointer = { x: clamp01(input.x!), y: clamp01(input.y!) };
          await this.#page.mouse.move(px, py).catch(() => {});
        }
        this.#heldButtons.add(button);
        await this.#page.mouse.down({ button }).catch(() => {});
        break;
      case "mouseup":
        if (px !== undefined && py !== undefined) {
          this.#pointer = { x: clamp01(input.x!), y: clamp01(input.y!) };
          await this.#page.mouse.move(px, py).catch(() => {});
        }
        this.#heldButtons.delete(button);
        await this.#page.mouse.up({ button }).catch(() => {});
        break;
      case "click":
        if (px !== undefined && py !== undefined) {
          this.#pointer = { x: clamp01(input.x!), y: clamp01(input.y!) };
          await this.#page.mouse.click(px, py, { button }).catch(() => {});
        }
        break;
      case "drag":
        if (px !== undefined && py !== undefined && input.toX !== undefined && input.toY !== undefined) {
          const tx = clamp01(input.toX) * this.width;
          const ty = clamp01(input.toY) * this.height;
          this.#pointer = { x: clamp01(input.toX), y: clamp01(input.toY) };
          await this.#page.mouse.move(px, py).catch(() => {});
          await this.#page.mouse.down({ button }).catch(() => {});
          await this.#page.mouse.move(tx, ty, { steps: 10 }).catch(() => {});
          await this.#page.mouse.up({ button }).catch(() => {});
        }
        break;
      case "wheel":
        await this.#page.mouse.wheel(0, input.deltaY ?? 0).catch(() => {});
        break;
      case "keydown":
        if (input.key) {
          const k = keyName(input.key);
          this.#heldKeys.add(k);
          await this.#page.keyboard.down(k).catch(() => {});
          this.#emitOp("submit", "human_keydown");
        }
        break;
      case "keyup":
        if (input.key) {
          const k = keyName(input.key);
          this.#heldKeys.delete(k);
          await this.#page.keyboard.up(k).catch(() => {});
          this.#emitOp("done", "human_keyup");
        }
        break;
    }
  }

  /** Releases every currently held key and mouse button in the Held-Input Ledger. Never waits on animations. */
  async releaseAll(): Promise<void> {
    const keys = [...this.#heldKeys];
    const buttons = [...this.#heldButtons];
    this.#heldKeys.clear();
    this.#heldButtons.clear();
    if (!this.#page.isClosed()) {
      for (const button of buttons) await this.#page.mouse.up({ button }).catch(() => {});
      for (const key of keys.reverse()) await this.#page.keyboard.up(key).catch(() => {});
    }
    if (keys.length || buttons.length) this.#emitOp("done", "release_all");
  }

  /** Stops the session, releases all inputs, finishes recording, writes `.ohmygame/playtest/<run>/report.json`, and closes the browser. */
  async stop(note?: string): Promise<PlayReport> {
    if (this.#stopped) return this.#report;
    this.#stopped = true;
    this.#interruptSeq += 1;
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined;
    }
    if (note) this.#appendTimeline("system", note);

    try {
      await this.releaseAll();
      if (!this.#page.isClosed()) {
        if (!this.#report.screenshots.length) await this.#captureShot().catch(() => {});
        this.#report.title = clipLine(await withTimeout(this.#page.title(), READ_TIMEOUT_MS, "reading page title").catch(() => this.#report.title));
        const finalState = await this.#readGameState();
        if (finalState !== undefined) this.#report.state = finalState;
      }

      if (this.#timeline.length) {
        this.#report.timeline = this.#timeline.map((entry) => ({ ...entry }));
      }

      let savedState: unknown = this.#report.state;
      if (this.#report.state !== undefined) {
        const serialized = JSON.stringify(this.#report.state);
        const bytes = serialized ? Buffer.byteLength(serialized, "utf8") : 0;
        if (bytes > MAX_STATE_BYTES) {
          const statePath = path.join(this.#folder, STATE_FILE);
          await writeFile(statePath, `${serialized}\n`);
          this.#report.state = { truncated: true, bytes, file: statePath };
          savedState = { truncated: true, bytes, file: STATE_FILE };
        }
      }

      if (this.#recording) {
        const video = path.join(this.#folder, VIDEO);
        const saved = await this.#recording.finish(video).catch((cause: unknown) => ({
          saved: false as const,
          why: cause instanceof Error ? cause.message : String(cause),
        }));
        if (saved.saved) {
          this.#report.video = video;
          if (saved.audio) this.#report.audio = saved.audio;
        } else {
          this.#report.noVideo = saved.why;
        }
      } else if (this.#cdp && this.#screencastActive) {
        this.#screencastActive = false;
        await this.#cdp.send("Page.stopScreencast").catch(() => {});
      }

      await writeFile(
        path.join(this.#folder, REPORT),
        `${JSON.stringify(
          {
            version: 1,
            ...this.#report,
            ...(savedState !== undefined ? { state: savedState } : {}),
            screenshots: this.#report.screenshots.map((file) => path.basename(file)),
            ...(this.#report.video ? { video: VIDEO } : {}),
            ...(this.#report.timeline
              ? {
                  timeline: this.#report.timeline.map((entry) => ({
                    ...entry,
                    ...(entry.screenshot ? { screenshot: path.basename(entry.screenshot) } : {}),
                  })),
                }
              : {}),
          },
          null,
          2,
        )}\n`,
      ).catch(() => {});
    } finally {
      this.#status = "stopped";
      this.#emitSession();
      for (const viewer of this.#viewers) {
        try {
          viewer.end();
        } catch {
          // Ignore broken pipe on shutdown.
        }
      }
      this.#viewers.clear();
      await (this.#closingBrowser ??= closeBrowser(this.#browser).catch(() => {}));
      await prune(this.#runsDir).catch(() => {});
      activeRuns.delete(this.#activeKey);
      this.#onStopped();
    }
    return this.#report;
  }

  #assertOpen(): void {
    if (this.#stopped || this.#disconnected) {
      throw new EngineError("not_found", `Playtest session ${this.id} has ended.`);
    }
  }

  #touch(): void {
    this.#hooks.activity();
    this.#armIdle();
  }

  #armIdle(): void {
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    if (this.#stopped) return;
    this.#idleTimer = setTimeout(() => {
      if (!this.#stopped) void this.stop("Stopped after 3 minutes of inactivity.").catch(() => {});
    }, IDLE_TIMEOUT_MS);
    this.#idleTimer.unref();
  }

  #enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#busy.then(work, work);
    this.#busy = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  /** Lazily enables CDP screencast only while at least one viewer is connected (0% encoder CPU when headless or hidden). */
  #syncScreencast(): void {
    if (!this.#cdp || this.#recording || this.#stopped) return;
    const want = this.#viewers.size > 0;
    if (want === this.#screencastActive) return;
    this.#screencastActive = want;
    if (want) {
      void this.#cdp
        .send("Page.startScreencast", {
          format: "jpeg",
          quality: STREAM_QUALITY,
          maxWidth: this.width,
          maxHeight: this.height,
          everyNthFrame: 2,
        })
        .catch(() => {
          this.#screencastActive = false;
        });
    } else {
      void this.#cdp.send("Page.stopScreencast").catch(() => {});
    }
  }

  #pushFrame(base64: string): void {
    this.#latestFrameBase64 = base64;
    this.#latestFrame = undefined;
    if (!this.#viewers.size) return;
    const buf = this.#ensureFrameBuffer();
    if (!buf) return;
    for (const viewer of this.#viewers) {
      if (viewer.destroyed || viewer.writableEnded) {
        this.#viewers.delete(viewer);
        continue;
      }
      if (viewer.writableNeedDrain) continue;
      this.#writeMjpegFrame(viewer, buf);
    }
  }

  #ensureFrameBuffer(): Buffer | undefined {
    if (this.#latestFrame) return this.#latestFrame;
    if (!this.#latestFrameBase64) return undefined;
    this.#latestFrame = Buffer.from(this.#latestFrameBase64, "base64");
    return this.#latestFrame;
  }

  #writeMjpegFrame(response: ServerResponse, buf: Buffer): void {
    if (!writeMjpegFrame(response, buf)) this.#viewers.delete(response);
  }

  async #setClockPaused(paused: boolean): Promise<void> {
    if (this.#page.isClosed()) return;
    await this.#page
      .evaluate((want) => {
        (globalThis as unknown as { __omgPlayClock?: { setPaused(next: boolean): boolean } }).__omgPlayClock?.setPaused(want);
      }, paused)
      .catch(() => {});
  }

  async #captureShot(): Promise<string> {
    const file = path.join(this.#folder, `${++this.#shotSeq}.jpg`);
    await this.#page.screenshot({ path: file, type: "jpeg", quality: SHOT_JPEG_QUALITY });
    this.#report.screenshots.push(file);
    if (this.#report.screenshots.length > MAX_SHOTS_KEPT) {
      this.#report.screenshots.splice(0, this.#report.screenshots.length - MAX_SHOTS_KEPT);
    }
    return file;
  }

  async #readGameState(): Promise<unknown> {
    if (this.#page.isClosed()) return undefined;
    return withTimeout(
      this.#page.evaluate(() => {
        const hook = (globalThis as unknown as { __OHMYGAME_PLAYTEST__?: unknown }).__OHMYGAME_PLAYTEST__;
        const snapshot = typeof hook === "object" && hook !== null ? (hook as { snapshot?: unknown }).snapshot : undefined;
        const value = typeof hook === "function" ? (hook as () => unknown)() : typeof snapshot === "function" ? (snapshot as () => unknown).call(hook) : hook;
        return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
      }),
      READ_TIMEOUT_MS,
      "reading __OHMYGAME_PLAYTEST__",
    ).catch(() => undefined);
  }

  async #readInteractiveElements(): Promise<InteractiveElementSummary[]> {
    if (this.#page.isClosed()) return [];
    return withTimeout(
      this.#page.evaluate<InteractiveElementSummary[]>(`(() => {
        const nodes = [...document.querySelectorAll('button, a, input, select, textarea, [role="button"], [tabindex], canvas')];
        const out = [];
        for (const el of nodes) {
          if (out.length >= 16) break;
          const rect = el.getBoundingClientRect();
          if (rect.width < 6 || rect.height < 6) continue;
          const style = getComputedStyle(el);
          if (style.visibility === "hidden" || style.display === "none" || Number(style.opacity) === 0) continue;
          const tag = el.tagName.toLowerCase();
          const label = (el.getAttribute("aria-label") || el.placeholder || el.textContent || el.id || tag).replace(/\\s+/g, " ").trim().slice(0, 60);
          const selector = el.id ? "#" + el.id : tag === "canvas" ? "canvas" : label && (tag === "button" || tag === "a") ? tag + ":has-text(" + JSON.stringify(label.slice(0, 32)) + ")" : tag;
          out.push({ tag, text: label, selector, x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2), width: Math.round(rect.width), height: Math.round(rect.height) });
        }
        return out;
      })()`),
      2_000,
      "reading interactive elements",
    ).catch(() => []);
  }

  async #checkUntil(until: ActUntilCondition, baselineStateJson: string | undefined): Promise<boolean> {
    if (this.#page.isClosed()) return true;
    if (until.selectorVisible) {
      const visible = await this.#page.locator(until.selectorVisible).first().isVisible().catch(() => false);
      if (visible) return true;
    }
    if (until.selectorHidden) {
      const visible = await this.#page.locator(until.selectorHidden).first().isVisible().catch(() => false);
      if (!visible) return true;
    }
    if (until.textContains) {
      const actual = ((await this.#page.locator(until.textContains.selector).first().innerText({ timeout: 500 }).catch(() => "")) ?? "").trim();
      if (actual.includes(until.textContains.text)) return true;
    }
    if (until.stateChanged) {
      const nowJson = JSON.stringify(await this.#readGameState());
      if (nowJson !== baselineStateJson) return true;
    }
    return false;
  }

  #diffElements(raw: InteractiveElementSummary[], forceFull: boolean): { elements: NumberedElement[]; diff: string[]; isDiff: boolean } {
    const numbered: NumberedElement[] = [];
    const currentMap = new Map<number, NumberedElement>();
    const seenKeys = new Set<string>();
    for (const item of raw) {
      const baseKey = `${item.tag}|${item.selector}`;
      let key = baseKey;
      let suffix = 1;
      while (seenKeys.has(key)) key = `${baseKey}#${++suffix}`;
      seenKeys.add(key);
      let id = this.#elementIds.get(key);
      if (id === undefined) {
        id = this.#elementNextId++;
        this.#elementIds.set(key, id);
      }
      const entry: NumberedElement = { id, ...item };
      numbered.push(entry);
      currentMap.set(id, entry);
    }

    const fmt = (el: NumberedElement) => `<${el.tag}> "${el.text}" (${el.x}, ${el.y}) ${el.selector}`;
    const isDiff = !forceFull && this.#hasObservedElements;
    const diff: string[] = [];

    if (!isDiff) {
      for (const el of numbered) diff.push(`@${el.id} ${fmt(el)}`);
    } else {
      for (const el of numbered) {
        const prev = this.#lastElements.get(el.id);
        if (!prev) {
          diff.push(`+@${el.id} ${fmt(el)}`);
        } else if (
          prev.text !== el.text ||
          Math.abs(prev.x - el.x) > 4 ||
          Math.abs(prev.y - el.y) > 4 ||
          Math.abs(prev.width - el.width) > 4 ||
          Math.abs(prev.height - el.height) > 4
        ) {
          diff.push(`~@${el.id} ${fmt(el)}`);
        }
      }
      for (const prevId of this.#lastElements.keys()) {
        if (!currentMap.has(prevId)) diff.push(`-@${prevId}`);
      }
    }

    this.#lastElements = currentMap;
    this.#hasObservedElements = true;
    return { elements: numbered, diff, isDiff };
  }

  async #buildObservation(
    screenshot?: string,
    stoppedAt?: string,
    extra: { fullElements?: boolean; untilMatched?: boolean; iterations?: number } = {},
  ): Promise<PlaySessionObservation> {
    const newErrors = this.#report.errors.slice(this.#lastReadErrorCount);
    const newConsole = this.#report.console.slice(this.#lastReadConsoleCount);
    const newFailedRequests = this.#report.failedRequests.slice(this.#lastReadFailedCount);
    this.#lastReadErrorCount = this.#report.errors.length;
    this.#lastReadConsoleCount = this.#report.console.length;
    this.#lastReadFailedCount = this.#report.failedRequests.length;
    const nudges = this.#pendingNudges.splice(0);
    const [state, rawElements] = !this.#stopped
      ? await Promise.all([this.#readGameState(), this.#readInteractiveElements()])
      : [undefined, [] as InteractiveElementSummary[]];
    const { elements, diff: elementsDiff, isDiff: elementsIsDiff } = this.#diffElements(rawElements, Boolean(extra.fullElements));
    return {
      sessionId: this.id,
      status: this.#status,
      url: this.url,
      title: this.#report.title,
      width: this.width,
      height: this.height,
      ...(screenshot ? { screenshot } : {}),
      elements,
      elementsDiff,
      elementsIsDiff,
      newErrors,
      newConsole,
      newFailedRequests,
      totalErrors: this.#report.errors.length + this.#report.failedRequests.length + this.#report.console.filter(isConsoleError).length,
      ...(state !== undefined ? { state } : {}),
      nudges,
      ...(stoppedAt ? { stoppedAt } : {}),
      ...(extra.untilMatched !== undefined ? { untilMatched: extra.untilMatched } : {}),
      ...(extra.iterations !== undefined ? { iterations: extra.iterations } : {}),
      stepsExecuted: this.#stepsExecuted,
      thinkPause: this.#thinkPause,
    };
  }

  async #waitInterruptible(ms: number, token: number): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (this.#stopped || this.#interruptSeq !== token) return false;
      await this.#page.waitForTimeout(Math.min(50, deadline - Date.now()));
    }
    return !this.#stopped && this.#interruptSeq === token;
  }

  async #preparePointer(action: string, xPx: number, yPx: number, token: number, label: string, toPx?: { x: number; y: number }): Promise<boolean> {
    const x = clamp01(xPx / this.width);
    const y = clamp01(yPx / this.height);
    const toX = toPx ? clamp01(toPx.x / this.width) : undefined;
    const toY = toPx ? clamp01(toPx.y / this.height) : undefined;
    this.#pointer = { x, y };
    this.#emitOp("prepare", action, { x, y, ...(toX !== undefined ? { toX, toY } : {}), label });
    if (this.#viewers.size > 0) {
      return this.#waitInterruptible(PREPARE_GLIDE_MS, token);
    }
    return !this.#stopped && this.#interruptSeq === token;
  }

  async #runInteractiveStep(step: InteractiveStep, token: number): Promise<void> {
    const page = this.#page;
    switch (step.kind) {
      case "wait":
        this.#emitOp("submit", "wait", { label: step.raw });
        await this.#waitInterruptible(step.ms, token);
        return;
      case "waitFor":
        this.#emitOp("submit", "wait", { label: step.raw });
        await page
          .locator(step.selector)
          .first()
          .waitFor({ state: "visible", timeout: WAIT_FOR_MS })
          .catch(() => {
            throw new StepError(`${step.selector} didn't show within ${WAIT_FOR_MS / 1000} seconds`);
          });
        return;
      case "press": {
        for (const key of step.keys) this.#heldKeys.add(key);
        this.#emitOp("submit", "press", { label: step.raw });
        try {
          await page.keyboard.press(step.keys.join("+"));
        } finally {
          for (const key of step.keys) this.#heldKeys.delete(key);
        }
        return;
      }
      case "hold": {
        for (const key of step.keys) {
          this.#heldKeys.add(key);
          await page.keyboard.down(key);
        }
        this.#emitOp("submit", "hold", { label: step.raw });
        try {
          await this.#waitInterruptible(step.ms, token);
        } finally {
          for (const key of [...step.keys].reverse()) {
            if (this.#heldKeys.delete(key) && !page.isClosed()) await page.keyboard.up(key).catch(() => {});
          }
        }
        return;
      }
      case "keyDown":
        this.#heldKeys.add(step.key);
        this.#emitOp("submit", "key_down", { label: step.raw });
        await page.keyboard.down(step.key);
        return;
      case "keyUp":
        this.#heldKeys.delete(step.key);
        this.#emitOp("submit", "key_up", { label: step.raw });
        await page.keyboard.up(step.key);
        return;
      case "move": {
        this.#emitOp("submit", "move", { label: step.raw });
        if (!(await this.#preparePointer("move", step.x, step.y, token, step.raw))) return;
        this.#pointerPx = { x: step.x, y: step.y };
        await page.mouse.move(step.x, step.y);
        return;
      }
      case "moveRel": {
        this.#emitOp("submit", "move_rel", { label: step.raw });
        const startX = this.#pointerPx.x || this.width / 2;
        const startY = this.#pointerPx.y || this.height / 2;
        const endX = Math.max(0, Math.min(this.width, startX + step.dx));
        const endY = Math.max(0, Math.min(this.height, startY + step.dy));
        if (!(await this.#preparePointer("move_rel", startX, startY, token, step.raw, { x: endX, y: endY }))) return;
        const stepDx = step.dx / step.steps;
        const stepDy = step.dy / step.steps;
        for (let i = 1; i <= step.steps; i++) {
          if (this.#stopped || this.#interruptSeq !== token) return;
          const nextX = Math.max(0, Math.min(this.width, startX + stepDx * i));
          const nextY = Math.max(0, Math.min(this.height, startY + stepDy * i));
          this.#pointerPx = { x: nextX, y: nextY };
          this.#pointer = { x: clamp01(nextX / this.width), y: clamp01(nextY / this.height) };
          await page.mouse.move(nextX, nextY);
          // Also emit explicit movementX/movementY for 3D games using Pointer Lock (`document.pointerLockElement`).
          await page
            .evaluate(
              ({ mx, my, cx, cy }) => {
                const target = (globalThis as unknown as { document?: { pointerLockElement?: EventTarget | null; activeElement?: EventTarget | null } }).document?.pointerLockElement;
                if (!target) return;
                const EventCtor = (globalThis as unknown as { MouseEvent?: new (type: string, init: Record<string, unknown>) => Event }).MouseEvent;
                if (!EventCtor) return;
                target.dispatchEvent(new EventCtor("mousemove", { bubbles: true, cancelable: true, clientX: cx, clientY: cy, movementX: mx, movementY: my }));
              },
              { mx: Math.round(stepDx), my: Math.round(stepDy), cx: Math.round(nextX), cy: Math.round(nextY) },
            )
            .catch(() => {});
        }
        return;
      }
      case "click": {
        this.#emitOp("submit", "click", { label: step.raw });
        if (!(await this.#preparePointer("click", step.x, step.y, token, step.raw))) return;
        this.#pointerPx = { x: step.x, y: step.y };
        await page.mouse.click(step.x, step.y);
        return;
      }
      case "clickElement": {
        const element = this.#lastElements.get(step.elementId);
        if (!element) throw new StepError(`STALE_SNAPSHOT: element @${step.elementId} is not in the current observation`);
        await this.#clickWithDriftGuard(element.selector, step.raw, token, { cx: element.x, cy: element.y, width: element.width, height: element.height });
        return;
      }
      case "clickSelector": {
        await this.#clickWithDriftGuard(step.selector, step.raw, token);
        return;
      }
      case "drag": {
        this.#emitOp("submit", "drag", { label: step.raw });
        if (!(await this.#preparePointer("drag", step.x1, step.y1, token, step.raw, { x: step.x2, y: step.y2 }))) return;
        await page.mouse.move(step.x1, step.y1);
        this.#heldButtons.add("left");
        await page.mouse.down({ button: "left" });
        try {
          await page.mouse.move(step.x2, step.y2, { steps: 10 });
          this.#pointerPx = { x: step.x2, y: step.y2 };
          this.#pointer = { x: clamp01(step.x2 / this.width), y: clamp01(step.y2 / this.height) };
        } finally {
          if (this.#heldButtons.delete("left") && !page.isClosed()) await page.mouse.up({ button: "left" }).catch(() => {});
        }
        return;
      }
      case "type":
        this.#emitOp("submit", "type", { label: step.raw });
        await page.keyboard.type(step.text);
        return;
      case "expectVisible": {
        const visible = await page.locator(step.selector).first().isVisible().catch(() => false);
        if (!visible) throw new StepError(`expected ${step.selector} to be visible`);
        return;
      }
      case "expectFocused": {
        const locator = page.locator(step.selector).first();
        if (!(await locator.count().catch(() => 0))) throw new StepError(`expected ${step.selector} to be focused, but nothing matches it`);
        const focused = await locator
          .evaluate((el) => {
            const doc = (globalThis as unknown as { document?: { activeElement?: unknown } }).document;
            const active = doc?.activeElement;
            const node = el as { contains?: (other: unknown) => boolean };
            return active === el || Boolean(active && node.contains?.(active));
          })
          .catch(() => false);
        if (!focused) throw new StepError(`expected ${step.selector} to be focused`);
        return;
      }
      case "expectText": {
        const locator = page.locator(step.selector).first();
        if (!(await locator.count().catch(() => 0))) throw new StepError(`expected ${step.selector} to contain "${step.text}", but nothing matches it`);
        const actual = ((await locator.innerText({ timeout: 3_000 }).catch(() => locator.textContent({ timeout: 3_000 }))) ?? "").trim();
        if (!actual.includes(step.text)) {
          const snippet = actual.length > 120 ? `${actual.slice(0, 120)}…` : actual;
          throw new StepError(`expected ${step.selector} to contain "${step.text}", got "${snippet}"`);
        }
        return;
      }
      case "shot":
        this.#emitOp("submit", "shot", { label: step.raw });
        await this.#captureShot();
        return;
    }
  }

  /**
   * Resolves a selector target, emits the `prepare` cursor glide, and re-verifies target geometry after the glide
   * (dsh `WINDOW_CHANGED` / drift discipline) so clicks never land blindly on a button that moved or vanished.
   */
  async #clickWithDriftGuard(
    selector: string,
    raw: string,
    token: number,
    expected?: { cx: number; cy: number; width: number; height: number },
  ): Promise<void> {
    const page = this.#page;
    this.#emitOp("submit", "click", { label: raw });
    const locator = page.locator(selector).first();
    const before = await locator.boundingBox({ timeout: 3_000 }).catch(() => null);
    if (!before) {
      const count = await locator.count().catch(() => 0);
      throw new StepError(count ? `TARGET_DRIFTED: ${selector} is not visible` : `could not click ${selector}: nothing matches it`);
    }
    const cx0 = before.x + before.width / 2;
    const cy0 = before.y + before.height / 2;
    if (expected) {
      const maxShift = Math.max(DRIFT_TOLERANCE_PX, Math.max(expected.width, expected.height) * 0.6);
      if (Math.hypot(cx0 - expected.cx, cy0 - expected.cy) > maxShift) {
        throw new StepError(`TARGET_DRIFTED: ${selector} moved from (${expected.cx}, ${expected.cy}) to (${Math.round(cx0)}, ${Math.round(cy0)})`);
      }
    }
    if (!(await this.#preparePointer("click", cx0, cy0, token, raw))) return;
    // Re-check geometry after pointer glide before sending the real click.
    const after = await locator.boundingBox({ timeout: 1_000 }).catch(() => null);
    if (!after) {
      throw new StepError(`TARGET_DRIFTED: ${selector} disappeared during pointer glide`);
    }
    const cx1 = after.x + after.width / 2;
    const cy1 = after.y + after.height / 2;
    const glideTolerance = Math.max(DRIFT_TOLERANCE_PX, Math.max(before.width, before.height) * 0.5);
    if (Math.hypot(cx1 - cx0, cy1 - cy0) > glideTolerance) {
      throw new StepError(`TARGET_DRIFTED: ${selector} moved during pointer glide (${Math.round(cx0)},${Math.round(cy0)} → ${Math.round(cx1)},${Math.round(cy1)})`);
    }
    this.#pointerPx = { x: cx1, y: cy1 };
    await page.click(selector, { timeout: 5_000, noWaitAfter: true }).catch(async (cause: unknown) => {
      const count = await page.locator(selector).count().catch(() => 0);
      const why = count ? whyNotClickable(cause) : "nothing matches it";
      throw new StepError(`could not click ${selector}: ${why}`);
    });
  }

  #appendTimeline(kind: PlaytestTimelineEntry["kind"], text: string, screenshot?: string): void {
    const entry: PlaytestTimelineEntry = {
      id: ++this.#timelineSeq,
      at: new Date().toISOString(),
      kind,
      text: clipLine(text),
      ...(screenshot ? { screenshot } : {}),
    };
    this.#timeline.push(entry);
    if (this.#timeline.length > MAX_TIMELINE_ENTRIES) this.#timeline.shift();
    this.#hooks.publishThought({ project: this.root, sessionId: this.id, entry });
  }

  #emitSession(): void {
    this.#hooks.publishSession({ project: this.root, session: this.summary() });
  }

  #emitOp(
    phase: PlaytestOpEvent["phase"],
    action: string,
    extra: Partial<Pick<PlaytestOpEvent, "x" | "y" | "toX" | "toY" | "label">> = {},
  ): void {
    this.#hooks.publishOp({
      project: this.root,
      sessionId: this.id,
      phase,
      action,
      heldKeys: [...this.#heldKeys],
      ...extra,
    });
  }
}

/** Manages active interactive playtest sessions across projects (at most 1 per project, 2 globally). */
export class PlaySessionManager {
  readonly #byId = new Map<string, LivePlaytestSession>();
  readonly #byProject = new Map<string, LivePlaytestSession>();
  readonly #hooks: PlaySessionHooks;

  constructor(hooks: PlaySessionHooks) {
    this.#hooks = hooks;
  }

  get hooks(): PlaySessionHooks {
    return this.#hooks;
  }

  getById(id: string): LivePlaytestSession | undefined {
    return this.#byId.get(id);
  }

  getForProject(root: string): LivePlaytestSession | undefined {
    return this.#byProject.get(root);
  }

  resolve(root: string, sessionId?: string): LivePlaytestSession {
    const session = sessionId ? this.#byId.get(sessionId) : this.#byProject.get(root);
    if (!session || session.stopped) {
      throw new EngineError("not_found", sessionId ? `No active playtest session ${sessionId}.` : "No active playtest session for this project. Run `omg playtest start` first.");
    }
    if (session.root !== root) {
      throw new EngineError("invalid_input", `Playtest session ${session.id} belongs to another project.`);
    }
    return session;
  }

  async #makeRoom(root: string): Promise<void> {
    const existing = this.#byProject.get(root);
    if (existing) await existing.stop("Replaced by a new live playtest session.").catch(() => {});
    while (this.#byId.size >= MAX_ACTIVE_SESSIONS) {
      const oldest = this.#byId.values().next().value;
      if (!oldest) break;
      await oldest.stop("Stopped to make room for another live playtest session.").catch(() => {});
    }
  }

  async start(options: PlaySessionStartOptions): Promise<PlaySession> {
    await this.#makeRoom(options.root);
    const session = await PlaySession.create(options, this.#hooks, () => {
      this.#byId.delete(session.id);
      if (this.#byProject.get(session.root) === session) this.#byProject.delete(session.root);
    });
    this.#byId.set(session.id, session);
    this.#byProject.set(session.root, session);
    this.#hooks.publishSession({ project: session.root, session: session.summary() });
    return session;
  }

  /** Starts and registers an external live session surface (e.g. a native OS game window) under the same slot limits. */
  async startWith<T extends LivePlaytestSession>(root: string, create: (hooks: PlaySessionHooks, onStopped: () => void) => Promise<T>): Promise<T> {
    await this.#makeRoom(root);
    let created: T | undefined;
    const session = await create(this.#hooks, () => {
      if (!created) return;
      this.#byId.delete(created.id);
      if (this.#byProject.get(created.root) === created) this.#byProject.delete(created.root);
    });
    created = session;
    this.#byId.set(session.id, session);
    this.#byProject.set(session.root, session);
    this.#hooks.publishSession({ project: session.root, session: session.summary() });
    return session;
  }

  /** Stops any active native window sessions bound to `appId` immediately, releasing all held inputs. */
  async revokeApp(appId: string, project?: string): Promise<number> {
    const targets = [...this.#byId.values()].filter((session) => session.appId === appId && (!project || session.root === project));
    await Promise.all(targets.map((session) => session.stop(`Stopped because access to ${appId} was revoked.`).catch(() => {})));
    return targets.length;
  }

  async stopProject(root: string, reason?: string): Promise<void> {
    const session = this.#byProject.get(root);
    if (session) await session.stop(reason).catch(() => {});
  }

  /** Pauses a project's live playtest when its chat enters `waiting` (dsh safety: never keep keys held during approval). */
  async pauseProject(root: string, reason?: string): Promise<void> {
    const session = this.#byProject.get(root);
    if (session && (session.status === "playing" || session.status === "thinking")) {
      await session.pause(reason).catch(() => {});
    }
  }

  async stopAll(): Promise<void> {
    const all = [...this.#byId.values()];
    await Promise.all(all.map((session) => session.stop().catch(() => {})));
  }
}
