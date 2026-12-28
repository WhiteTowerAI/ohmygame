// Native OS window live playtest driver + session (`omg playtest windows`, `omg playtest start --window <id>`).
// Drives native game/engine windows (Godot, Unity, TapTap Maker, standalone builds) through OhMyGame's own
// Rust desktop helper (`ohmygame-desktop --cua-helper`) with zero Swift/.NET toolchains, implementing dsh's
// exact discipline: per-app consent, inputGap human-activity avoidance, post-glide WINDOW_CHANGED drift guard,
// relative mouse movement (`move_rel`), Held-Input Ledger, live MJPEG streaming, and PlaytestPanel archival.
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  PlaytestBounds,
  PlaytestOpEvent,
  PlaytestSessionStatus,
  PlaytestSessionSummary,
  PlaytestTimelineEntry,
  PlaytestWindowInfo,
} from "@omg/protocol";
import { EngineError } from "../core/errors.ts";
import { appIdentityOf } from "./consent.ts";
import {
  activeRuns,
  allocateRunFolder,
  clipLine,
  type PlayReport,
  prune,
  REPORT,
  safePlaytestDir,
} from "./play.ts";
import {
  type ActUntilCondition,
  clamp01,
  type HumanInputPayload,
  IDLE_TIMEOUT_MS,
  type InteractiveStep,
  type LivePlaytestSession,
  MAX_SHOTS_KEPT,
  MAX_TIMELINE_ENTRIES,
  type PlaySessionHooks,
  type PlaySessionObservation,
  PREPARE_GLIDE_MS,
  STREAM_BOUNDARY,
  writeMjpegFrame,
} from "./session.ts";

const STREAM_QUALITY = 70;
const STREAM_MAX_LONG_EDGE = 1280;
const SHOT_QUALITY = 68;
const SHOT_MAX_LONG_EDGE = 960;
const SHOT_MAX_BYTES = 85_000;
const STREAM_INTERVAL_MS = 42; // ~24 fps silky live window stream backed by persistent SCStream
const INPUT_GAP_CACHE_MS = 200;
const INPUT_GAP_QUIET_MS = 450;
const INPUT_GAP_MAX_WAIT_MS = 1_500;
const WINDOW_DRIFT_TOLERANCE_PX = 12;
const HELPER_RPC_TIMEOUT_MS = 15_000;

export interface NativePermissions {
  platform: string;
  available: boolean;
  screenRecording: boolean;
  accessibility: boolean;
  detail?: string;
}

export interface NativeHelperTransport {
  request<T = Record<string, unknown>>(payload: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  close(): void;
}

/** Resolves the OhMyGame desktop binary that ships the built-in `--cua-helper` JSON-lines native window service. */
export function findNativeHelperBinary(): { program: string; args: string[] } | undefined {
  const override = process.env.OMG_PLAYTEST_NATIVE_HELPER?.trim();
  if (override) return { program: override, args: [] };

  const exe = process.platform === "win32" ? ".exe" : "";
  const candidates: string[] = [];
  if (process.env.OMG_DESKTOP_BIN?.trim()) candidates.push(process.env.OMG_DESKTOP_BIN.trim());

  // Source checkout (`apps/desktop/target/debug|release/ohmygame-desktop`).
  try {
    const repo = path.resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
    candidates.push(
      path.join(repo, `apps/desktop/target/debug/ohmygame-desktop${exe}`),
      path.join(repo, `apps/desktop/target/release/ohmygame-desktop${exe}`),
    );
  } catch {
    // Ignore when bundled outside source tree.
  }

  // Installed macOS `.app` bundle or sibling packaged desktop binary.
  if (process.platform === "darwin") {
    candidates.push("/Applications/OhMyGame.app/Contents/MacOS/ohmygame-desktop");
  }
  const found = candidates.find((candidate) => existsSync(candidate));
  return found ? { program: found, args: ["--cua-helper"] } : undefined;
}

/** Minimal valid 1x1 JPEG used by the deterministic test fake native helper. */
const FAKE_JPEG_BASE64 =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";

/** Deterministic in-process fake native helper enabled via `OMG_PLAYTEST_NATIVE_FAKE=1` for CI/tests. */
function createFakeNativeTransport(): NativeHelperTransport {
  let bounds: PlaytestBounds = { x: 100, y: 80, width: 960, height: 640 };
  let idleMs = 2_000;
  const ops: Record<string, unknown>[] = [];
  return {
    async request<T>(payload: Record<string, unknown>): Promise<T> {
      const cmd = String(payload.cmd ?? "");
      if (cmd === "permissions") {
        return { platform: process.platform, available: true, screenRecording: true, accessibility: true } as T;
      }
      if (cmd === "list_windows") {
        const win: PlaytestWindowInfo = {
          windowId: "win-fake-godot",
          appId: "bundle:org.godotengine.godot",
          appName: "Godot",
          title: "My Godot Game (DEBUG)",
          pid: 4242,
          bundleId: "org.godotengine.godot",
          bounds: { ...bounds },
          scale: 2,
        };
        return { windows: [win] } as T;
      }
      if (cmd === "window_info") {
        if (payload.windowId !== "win-fake-godot") return { window: null } as T;
        return {
          window: {
            windowId: "win-fake-godot",
            appId: "bundle:org.godotengine.godot",
            appName: "Godot",
            title: "My Godot Game (DEBUG)",
            pid: 4242,
            bundleId: "org.godotengine.godot",
            bounds: { ...bounds },
            scale: 2,
          },
        } as T;
      }
      if (cmd === "capture") {
        return { jpegBase64: FAKE_JPEG_BASE64, width: bounds.width, height: bounds.height, bounds: { ...bounds } } as T;
      }
      if (cmd === "input_gap") {
        return { idleMs } as T;
      }
      if (cmd === "act") {
        ops.push(payload);
        return { ok: true, bounds: { ...bounds }, opCount: ops.length } as T;
      }
      if (cmd === "stage_offscreen") {
        return { staged: true, bounds: { ...bounds } } as T;
      }
      if (cmd === "unstage_offscreen") {
        return { ok: true } as T;
      }
      if (cmd === "watch_and_stage") {
        const win: PlaytestWindowInfo = {
          windowId: "win-fake-godot",
          appId: "bundle:org.godotengine.godot",
          appName: "Godot",
          title: "My Godot Game (DEBUG)",
          pid: 4242,
          bundleId: "org.godotengine.godot",
          bounds: { ...bounds },
          scale: 2,
        };
        return { window: win, staged: true } as T;
      }
      return { ok: true } as T;
    },
    close() {},
  };
}

/** Persistent JSON-lines stdio client talking to `ohmygame-desktop --cua-helper`. */
class ProcessNativeTransport implements NativeHelperTransport {
  readonly #program: string;
  readonly #args: string[];
  #child: ChildProcessByStdio<Writable, Readable, null> | undefined;
  #buffer = "";
  #seq = 0;
  readonly #pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();

  constructor(program: string, args: string[]) {
    this.#program = program;
    this.#args = args;
  }

  #ensureStarted(): ChildProcessByStdio<Writable, Readable, null> {
    if (this.#child && this.#child.exitCode === null && !this.#child.killed) return this.#child;
    const child = spawn(this.#program, this.#args, { stdio: ["pipe", "pipe", "ignore"] });
    this.#child = child;
    this.#buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      let searchFrom = this.#buffer.length;
      this.#buffer += chunk;
      let start = 0;
      let nl = this.#buffer.indexOf("\n", searchFrom);
      while (nl >= 0) {
        const line = this.#buffer.slice(start, nl).trim();
        start = nl + 1;
        nl = this.#buffer.indexOf("\n", start);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as { id?: number; ok?: boolean; data?: unknown; error?: string };
          if (typeof msg.id === "number") {
            const waiter = this.#pending.get(msg.id);
            if (waiter) {
              this.#pending.delete(msg.id);
              clearTimeout(waiter.timer);
              if (msg.ok === false) waiter.reject(new Error(msg.error || "Native helper failed"));
              else waiter.resolve(msg.data ?? msg);
            }
          }
        } catch {
          // Ignore non-JSON log lines.
        }
      }
      if (start > 0) {
        this.#buffer = start >= this.#buffer.length ? "" : this.#buffer.slice(start);
      }
    });
    const failAll = (reason: string) => {
      if (this.#child === child) this.#child = undefined;
      for (const [id, waiter] of this.#pending) {
        this.#pending.delete(id);
        clearTimeout(waiter.timer);
        waiter.reject(new Error(reason));
      }
    };
    child.on("error", (err) => failAll(`Native window helper error: ${err.message}`));
    child.on("exit", (code, signal) => failAll(`Native window helper exited (${signal ?? code ?? "unknown"})`));
    return child;
  }

  request<T = Record<string, unknown>>(payload: Record<string, unknown>, timeoutMs = HELPER_RPC_TIMEOUT_MS): Promise<T> {
    const child = this.#ensureStarted();
    const id = ++this.#seq;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`Native window helper timed out after ${timeoutMs}ms (${String(payload.cmd ?? "request")})`));
      }, timeoutMs);
      timer.unref();
      this.#pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      try {
        child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`);
      } catch (cause) {
        this.#pending.delete(id);
        clearTimeout(timer);
        reject(cause instanceof Error ? cause : new Error(String(cause)));
      }
    });
  }

  close(): void {
    const child = this.#child;
    this.#child = undefined;
    for (const [id, waiter] of this.#pending) {
      this.#pending.delete(id);
      clearTimeout(waiter.timer);
      waiter.reject(new Error("Native window helper closed"));
    }
    if (child && child.exitCode === null) {
      try {
        child.kill();
      } catch {
        // Ignore already-exited helper.
      }
    }
  }
}

/** Singleton manager for the built-in Rust native window helper process. */
export class NativeWindowDriver {
  #transport: NativeHelperTransport | undefined;

  #getTransport(): NativeHelperTransport | undefined {
    if (process.env.OMG_PLAYTEST_NATIVE_FAKE === "1") {
      return (this.#transport ??= createFakeNativeTransport());
    }
    if (this.#transport) return this.#transport;
    const bin = findNativeHelperBinary();
    if (!bin) return undefined;
    this.#transport = new ProcessNativeTransport(bin.program, bin.args);
    return this.#transport;
  }

  async permissions(): Promise<NativePermissions> {
    const transport = this.#getTransport();
    if (!transport) {
      return {
        platform: process.platform,
        available: false,
        screenRecording: false,
        accessibility: false,
        detail: "Build or install the OhMyGame desktop app (`apps/desktop`) to enable native window playtesting.",
      };
    }
    try {
      return await transport.request<NativePermissions>({ cmd: "permissions" }, 5_000);
    } catch (cause) {
      return {
        platform: process.platform,
        available: false,
        screenRecording: false,
        accessibility: false,
        detail: cause instanceof Error ? cause.message : String(cause),
      };
    }
  }

  async listWindows(): Promise<PlaytestWindowInfo[]> {
    const transport = this.#getTransport();
    if (!transport) return [];
    const res = await transport.request<{ windows?: PlaytestWindowInfo[] }>({ cmd: "list_windows" }, 8_000);
    return (res.windows ?? []).map((win) => ({ ...win, appId: appIdentityOf(win).appId }));
  }

  async getWindow(windowId: string): Promise<PlaytestWindowInfo | undefined> {
    const transport = this.#getTransport();
    if (!transport) return undefined;
    const res = await transport.request<{ window?: PlaytestWindowInfo | null }>({ cmd: "window_info", windowId }, 5_000);
    if (!res.window) return undefined;
    return { ...res.window, appId: appIdentityOf(res.window).appId };
  }

  /** Arms the native 8ms watcher to catch an app matching `appPattern` on its first frame and park it off-edge. */
  async watchAndStage(appPattern: string, timeoutMs = 15_000): Promise<{ window?: PlaytestWindowInfo; staged: boolean }> {
    const transport = this.requireTransport();
    const res = await transport.request<{ window?: PlaytestWindowInfo | null; staged?: boolean }>(
      { cmd: "watch_and_stage", appPattern, timeoutMs },
      timeoutMs + 4_000,
    );
    if (!res.window) return { staged: false };
    return { window: { ...res.window, appId: appIdentityOf(res.window).appId }, staged: Boolean(res.staged) };
  }

  requireTransport(): NativeHelperTransport {
    const transport = this.#getTransport();
    if (!transport) {
      throw new EngineError(
        "unavailable",
        "Native window playtest helper is not available. Run from the OhMyGame desktop app or build `apps/desktop`.",
      );
    }
    return transport;
  }

  close(): void {
    this.#transport?.close();
    this.#transport = undefined;
  }
}

const delayMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Live playtest session bound to a native OS window (Godot, Unity, TapTap Maker, standalone game). */
export class NativeWindowSession implements LivePlaytestSession {
  readonly id: string;
  readonly root: string;
  readonly url: string;
  readonly target = "window" as const;
  readonly windowId: string;
  readonly appId: string;
  readonly appName: string;
  readonly goal?: string;
  readonly startedAt: string;
  width: number;
  height: number;
  #bounds: PlaytestBounds;
  #lastObservedSize: { width: number; height: number };
  #lastShotSize: { width: number; height: number };
  readonly #offscreen: boolean;
  readonly #title: string;
  readonly #folder: string;
  readonly #runsDir: string;
  readonly #activeKey: string;
  readonly #transport: NativeHelperTransport;
  readonly #hooks: PlaySessionHooks;
  readonly #onStopped: () => void;
  readonly #report: PlayReport;
  readonly #timeline: PlaytestTimelineEntry[] = [];
  readonly #pendingNudges: string[] = [];
  readonly #heldKeys = new Set<string>();
  readonly #heldButtons = new Set<"left" | "middle" | "right">();
  readonly #viewers = new Set<ServerResponse>();
  #status: PlaytestSessionStatus = "thinking";
  #stepsExecuted = 0;
  #pointer: { x: number; y: number } | undefined;
  #pointerPx: { x: number; y: number } = { x: 0, y: 0 };
  #timelineSeq = 0;
  #shotSeq = 0;
  #latestFrame: Buffer | undefined;
  #lastStreamSeq: number | undefined;
  #lastInputGapOkAt = 0;
  #streamTimer: ReturnType<typeof setInterval> | undefined;
  #streamInFlight = false;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  #interruptSeq = 0;
  #stopped = false;
  #busy: Promise<void> = Promise.resolve();

  private constructor(params: {
    id: string;
    root: string;
    window: PlaytestWindowInfo;
    goal?: string;
    folder: string;
    runsDir: string;
    activeKey: string;
    offscreen: boolean;
    transport: NativeHelperTransport;
    hooks: PlaySessionHooks;
    onStopped: () => void;
  }) {
    this.id = params.id;
    this.root = params.root;
    this.windowId = params.window.windowId;
    this.appId = params.window.appId;
    this.appName = params.window.appName;
    this.#title = params.window.title || params.window.appName;
    this.url = `window://${this.windowId}`;
    this.goal = params.goal;
    this.startedAt = new Date().toISOString();
    this.#bounds = { ...params.window.bounds };
    this.width = Math.max(1, Math.round(params.window.bounds.width));
    this.height = Math.max(1, Math.round(params.window.bounds.height));
    this.#lastObservedSize = { width: this.width, height: this.height };
    this.#lastShotSize = { width: this.width, height: this.height };
    this.#folder = params.folder;
    this.#runsDir = params.runsDir;
    this.#activeKey = params.activeKey;
    this.#offscreen = params.offscreen;
    this.#transport = params.transport;
    this.#hooks = params.hooks;
    this.#onStopped = params.onStopped;
    this.#report = {
      title: this.#title,
      screenshots: [],
      errors: [],
      console: [],
      failedRequests: [],
    };
    this.#armIdle();
  }

  static async create(
    options: { root: string; window: PlaytestWindowInfo; goal?: string; alreadyStaged?: boolean },
    transport: NativeHelperTransport,
    hooks: PlaySessionHooks,
    onStopped: () => void,
  ): Promise<NativeWindowSession> {
    const runs = await safePlaytestDir(options.root, true);
    const folder = await allocateRunFolder(runs);
    const activeKey = path.resolve(folder);
    activeRuns.add(activeKey);
    try {
      await prune(runs);
      let offscreen = Boolean(options.alreadyStaged);
      let effectiveWindow: PlaytestWindowInfo = options.window;
      if (!offscreen) {
        // Park the native game window off the rightmost display edge (with behind-host fallback) so it streams inside Playtest without covering the workspace.
        const staged = await transport
          .request<{ staged?: boolean; bounds?: PlaytestBounds }>({ cmd: "stage_offscreen", windowId: options.window.windowId }, 6_000)
          .catch(() => ({ staged: false as const, bounds: undefined }));
        offscreen = Boolean(staged.staged);
        if (staged.bounds) effectiveWindow = { ...options.window, bounds: staged.bounds };
      }
      return new NativeWindowSession({
        id: `ps_${randomBytes(6).toString("hex")}`,
        root: options.root,
        window: effectiveWindow,
        goal: options.goal?.trim() || undefined,
        folder,
        runsDir: runs,
        activeKey,
        offscreen,
        transport,
        hooks,
        onStopped,
      });
    } catch (cause) {
      await transport.request({ cmd: "unstage_offscreen", windowId: options.window.windowId }, 3_000).catch(() => {});
      activeRuns.delete(activeKey);
      throw cause;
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
      target: "window",
      windowId: this.windowId,
      appId: this.appId,
      appName: this.appName,
      bounds: { ...this.#bounds },
      ...(this.#offscreen ? { offscreen: true } : {}),
      url: this.url,
      title: this.#title,
      ...(this.goal ? { goal: this.goal } : {}),
      width: this.width,
      height: this.height,
      status: this.#status,
      thinkPause: false,
      recording: false,
      startedAt: this.startedAt,
      stepsExecuted: this.#stepsExecuted,
      errorCount: this.#report.errors.length,
      heldKeys: [...this.#heldKeys],
      ...(this.#pointer ? { pointer: { ...this.#pointer } } : {}),
      timeline: this.#timeline.slice(-50),
    };
  }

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
    const detach = () => {
      this.#viewers.delete(response);
      if (this.#viewers.size === 0) this.#stopPollingFrames();
    };
    response.on("close", detach);
    response.on("error", detach);

    if (this.#latestFrame) {
      this.#writeMjpegFrame(response, this.#latestFrame);
    } else {
      void this.#pollOneFrame();
    }
    this.#ensurePollingFrames();
  }

  async observe(options: { shot?: boolean; fullElements?: boolean } = {}): Promise<PlaySessionObservation> {
    this.#assertOpen();
    this.#touch();
    return this.#enqueue(async () => {
      this.#assertOpen();
      const screenshot = options.shot !== false ? await this.#captureShot() : undefined;
      return this.#buildObservation(screenshot);
    });
  }

  async act(options: { thought?: string; steps: InteractiveStep[]; until?: ActUntilCondition; captureShot?: boolean }): Promise<PlaySessionObservation> {
    this.#assertOpen();
    if (options.until) {
      throw new EngineError("invalid_input", "Conditional `until` micro-loops use DOM/game-state hooks which are only supported in web playtest sessions.");
    }
    this.#touch();
    return this.#enqueue(async () => {
      this.#assertOpen();
      if (options.thought?.trim()) this.#appendTimeline("thought", options.thought.trim());

      if (this.#status === "paused" || this.#status === "takeover") {
        const screenshot = options.captureShot !== false ? await this.#captureShot() : undefined;
        return this.#buildObservation(screenshot, `Session is ${this.#status}; no input was sent.`);
      }

      const token = this.#interruptSeq;
      this.#status = "playing";
      this.#emitSession();

      // Refresh live window bounds before executing so docking/panel-resize changes map coordinates accurately.
      const latestInfo = await this.#transport
        .request<{ window?: PlaytestWindowInfo | null }>({ cmd: "window_info", windowId: this.windowId }, 3_000)
        .catch(() => ({ window: undefined }));
      if (latestInfo.window?.bounds) this.#updateBounds(latestInfo.window.bounds);

      let stoppedAt: string | undefined;
      const needsInput = options.steps.some((s) => s.kind !== "wait" && s.kind !== "shot");
      let focusHeld = false;
      try {
        if (needsInput) {
          await this.#waitForInputGap(token);
          await this.#transport.request({ cmd: "act", windowId: this.windowId, op: { kind: "focus_begin" } }, 3_000).catch(() => {});
          focusHeld = true;
        }
        for (const [index, step] of options.steps.entries()) {
          if (this.#stopped || this.#interruptSeq !== token) {
            stoppedAt = `interrupted before step ${index + 1} (${this.#status})`;
            break;
          }
          try {
            await this.#runStep(step, token);
            this.#stepsExecuted += 1;
          } catch (cause) {
            if (this.#stopped || this.#interruptSeq !== token) {
              stoppedAt = `interrupted during step ${index + 1} (${this.#status})`;
              break;
            }
            stoppedAt = `step ${index + 1} of ${options.steps.length}: ${cause instanceof Error ? cause.message : String(cause)}`;
            break;
          }
        }
      } finally {
        if (focusHeld) {
          await this.#transport.request({ cmd: "act", windowId: this.windowId, op: { kind: "focus_end" } }, 3_000).catch(() => {});
        }
        if (!this.#stopped && this.#status === "playing") {
          this.#status = "thinking";
          this.#emitSession();
        }
        this.#emitOp("done", "batch");
      }

      const screenshot = !this.#stopped && options.captureShot !== false ? await this.#captureShot() : undefined;
      return this.#buildObservation(screenshot, stoppedAt);
    });
  }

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

  async resume(): Promise<PlaytestSessionSummary> {
    this.#assertOpen();
    this.#touch();
    if (this.#status === "paused") {
      this.#status = "thinking";
      this.#emitSession();
    }
    return this.summary();
  }

  async takeover(): Promise<PlaytestSessionSummary> {
    this.#assertOpen();
    this.#touch();
    if (this.#status === "takeover") {
      if (!this.#offscreen) {
        await this.#transport.request({ cmd: "act", windowId: this.windowId, op: { kind: "focus" } }, 4_000).catch(() => {});
      }
      return this.summary();
    }
    this.#interruptSeq += 1;
    await this.releaseAll();
    if (!this.#offscreen) {
      // Only raise the real OS window when it isn't isolated off-edge/behind OhMyGame.
      await this.#transport.request({ cmd: "act", windowId: this.windowId, op: { kind: "focus" } }, 4_000).catch(() => {});
    }
    this.#status = "takeover";
    this.#appendTimeline("system", this.#offscreen ? "Player took control inside the Playtest panel." : "Player took control of the native window.");
    this.#emitSession();
    return this.summary();
  }

  async handback(note?: string): Promise<PlaytestSessionSummary> {
    this.#assertOpen();
    this.#touch();
    await this.releaseAll();
    this.#status = "thinking";
    const msg = note?.trim() ? `Player handed control back: ${note.trim()}` : "Player handed control back; observe the native window before acting.";
    this.#pendingNudges.push(msg);
    this.#appendTimeline("system", msg);
    this.#emitSession();
    return this.summary();
  }

  nudge(text: string): PlaytestSessionSummary {
    this.#assertOpen();
    this.#touch();
    const cleaned = text.trim();
    if (!cleaned) throw new EngineError("invalid_input", "Nudge text cannot be empty.");
    this.#pendingNudges.push(cleaned);
    this.#appendTimeline("nudge", cleaned);
    return this.summary();
  }

  async mark(text?: string): Promise<{ summary: PlaytestSessionSummary; screenshot: string }> {
    this.#assertOpen();
    this.#touch();
    const screenshot = await this.#captureShot();
    this.#appendTimeline("mark", text?.trim() || "Marked moment for review", screenshot);
    return { summary: this.summary(), screenshot };
  }

  async setThinkPause(_enabled: boolean): Promise<PlaytestSessionSummary> {
    return this.summary();
  }

  async humanInput(input: HumanInputPayload): Promise<void> {
    this.#assertOpen();
    if (this.#status !== "takeover") {
      throw new EngineError("invalid_input", "Direct input is only accepted while in takeover mode.");
    }
    this.#touch();
    const x = input.x !== undefined ? Math.round(clamp01(input.x) * this.width) : undefined;
    const y = input.y !== undefined ? Math.round(clamp01(input.y) * this.height) : undefined;
    const toX = input.toX !== undefined ? Math.round(clamp01(input.toX) * this.width) : undefined;
    const toY = input.toY !== undefined ? Math.round(clamp01(input.toY) * this.height) : undefined;
    const op: Record<string, unknown> =
      input.kind === "drag" && x !== undefined && y !== undefined && toX !== undefined && toY !== undefined
        ? { kind: "drag", x1: x, y1: y, x2: toX, y2: toY, ...(input.button ? { button: input.button } : {}) }
        : {
            kind: input.kind,
            ...(x !== undefined ? { x } : {}),
            ...(y !== undefined ? { y } : {}),
            ...(input.button ? { button: input.button } : {}),
            ...(input.key ? { key: input.key } : {}),
            ...(input.deltaY !== undefined ? { deltaY: input.deltaY } : {}),
            ...(input.dragging ? { dragging: true } : {}),
          };
    await this.#enqueue(async () => {
      if (this.#stopped) return;
      await this.#transport.request({ cmd: "act", windowId: this.windowId, op }).catch(() => {});
    });
  }

  async releaseAll(): Promise<void> {
    const keys = [...this.#heldKeys];
    const buttons = [...this.#heldButtons];
    this.#heldKeys.clear();
    this.#heldButtons.clear();
    for (const button of buttons) {
      await this.#transport.request({ cmd: "act", windowId: this.windowId, op: { kind: "mouseup", button } }).catch(() => {});
    }
    for (const key of keys.reverse()) {
      await this.#transport.request({ cmd: "act", windowId: this.windowId, op: { kind: "keyup", key } }).catch(() => {});
    }
    if (keys.length || buttons.length) this.#emitOp("done", "release_all");
  }

  async stop(note?: string): Promise<PlayReport> {
    if (this.#stopped) return this.#report;
    this.#stopped = true;
    this.#interruptSeq += 1;
    this.#stopPollingFrames();
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined;
    }
    if (note) this.#appendTimeline("system", note);
    try {
      await this.releaseAll();
      if (!this.#report.screenshots.length) await this.#captureShot().catch(() => {});
      if (this.#timeline.length) this.#report.timeline = this.#timeline.map((e) => ({ ...e }));
      await writeFile(
        path.join(this.#folder, REPORT),
        `${JSON.stringify(
          {
            version: 1,
            ...this.#report,
            screenshots: this.#report.screenshots.map((f) => path.basename(f)),
            ...(this.#report.timeline
              ? {
                  timeline: this.#report.timeline.map((e) => ({
                    ...e,
                    ...(e.screenshot ? { screenshot: path.basename(e.screenshot) } : {}),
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
          // Ignore broken pipe.
        }
      }
      this.#viewers.clear();
      if (this.#offscreen) {
        await this.#transport.request({ cmd: "unstage_offscreen", windowId: this.windowId }, 3_000).catch(() => {});
      }
      await prune(this.#runsDir).catch(() => {});
      activeRuns.delete(this.#activeKey);
      this.#onStopped();
    }
    return this.#report;
  }

  #assertOpen(): void {
    if (this.#stopped) throw new EngineError("not_found", `Playtest session ${this.id} has ended.`);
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

  #ensurePollingFrames(): void {
    if (this.#streamTimer || this.#stopped) return;
    this.#streamTimer = setInterval(() => {
      if (!this.#stopped && this.#viewers.size > 0) void this.#pollOneFrame();
    }, STREAM_INTERVAL_MS);
    this.#streamTimer.unref();
  }

  #stopPollingFrames(): void {
    if (this.#streamTimer) {
      clearInterval(this.#streamTimer);
      this.#streamTimer = undefined;
    }
  }

  async #pollOneFrame(): Promise<void> {
    if (this.#streamInFlight || this.#stopped) return;
    this.#streamInFlight = true;
    try {
      const cap = await this.#transport.request<{ jpegBase64?: string; unchanged?: boolean; seq?: number; bounds?: PlaytestBounds }>(
        {
          cmd: "capture",
          windowId: this.windowId,
          quality: STREAM_QUALITY,
          maxLongEdge: STREAM_MAX_LONG_EDGE,
          ...(this.#lastStreamSeq !== undefined ? { sinceSeq: this.#lastStreamSeq } : {}),
        },
        4_000,
      );
      if (cap.bounds) this.#updateBounds(cap.bounds);
      if (typeof cap.seq === "number") this.#lastStreamSeq = cap.seq;
      if (cap.unchanged) return;
      if (cap.jpegBase64) {
        this.#latestFrame = Buffer.from(cap.jpegBase64, "base64");
        for (const viewer of this.#viewers) {
          if (viewer.destroyed || viewer.writableEnded) {
            this.#viewers.delete(viewer);
            continue;
          }
          if (!viewer.writableNeedDrain) this.#writeMjpegFrame(viewer, this.#latestFrame);
        }
      }
    } catch {
      // Transient capture failure; keep polling while session stays alive.
    } finally {
      this.#streamInFlight = false;
    }
  }

  #updateBounds(next: PlaytestBounds): void {
    const changed =
      Math.abs(next.x - this.#bounds.x) > 1 ||
      Math.abs(next.y - this.#bounds.y) > 1 ||
      Math.abs(next.width - this.#bounds.width) > 1 ||
      Math.abs(next.height - this.#bounds.height) > 1;
    if (!changed) return;
    this.#bounds = { ...next };
    this.width = Math.max(1, Math.round(next.width));
    this.height = Math.max(1, Math.round(next.height));
    this.#emitSession();
  }

  #writeMjpegFrame(response: ServerResponse, buf: Buffer): void {
    if (!writeMjpegFrame(response, buf)) this.#viewers.delete(response);
  }

  async #captureShot(): Promise<string> {
    const cap = await this.#transport.request<{ jpegBase64?: string; width?: number; height?: number; bounds?: PlaytestBounds }>(
      { cmd: "capture", windowId: this.windowId, quality: SHOT_QUALITY, maxLongEdge: SHOT_MAX_LONG_EDGE, maxBytes: SHOT_MAX_BYTES },
      8_000,
    );
    if (cap.bounds) this.#updateBounds(cap.bounds);
    if (!cap.jpegBase64) throw new Error("Captured window frame was empty.");
    const shotW = typeof cap.width === "number" && cap.width > 0 ? Math.round(cap.width) : this.width;
    const shotH = typeof cap.height === "number" && cap.height > 0 ? Math.round(cap.height) : this.height;
    this.#lastShotSize = { width: shotW, height: shotH };
    const bytes = Buffer.from(cap.jpegBase64, "base64");
    this.#latestFrame = bytes;
    const file = path.join(this.#folder, `${++this.#shotSeq}.jpg`);
    await writeFile(file, bytes);
    this.#report.screenshots.push(file);
    if (this.#report.screenshots.length > MAX_SHOTS_KEPT) {
      this.#report.screenshots.splice(0, this.#report.screenshots.length - MAX_SHOTS_KEPT);
    }
    return file;
  }

  async #waitInterruptible(ms: number, token: number): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (this.#stopped || this.#interruptSeq !== token) return false;
      await delayMs(Math.min(40, Math.max(1, deadline - Date.now())));
    }
    return !this.#stopped && this.#interruptSeq === token;
  }

  /** Waits for a quiet human-input gap (`dsh` `inputGap` discipline: keyboard-only for off-screen exact-focus, all for main screen). */
  async #waitForInputGap(token: number): Promise<void> {
    if (Date.now() - this.#lastInputGapOkAt < INPUT_GAP_CACHE_MS) return;
    const scope = this.#offscreen ? "keyboard" : "all";
    const deadline = Date.now() + INPUT_GAP_MAX_WAIT_MS;
    while (Date.now() < deadline) {
      if (this.#stopped || this.#interruptSeq !== token) return;
      const gap = await this.#transport.request<{ idleMs?: number }>({ cmd: "input_gap", scope }, 2_000).catch(() => ({ idleMs: INPUT_GAP_QUIET_MS }));
      if ((gap.idleMs ?? INPUT_GAP_QUIET_MS) >= INPUT_GAP_QUIET_MS) {
        this.#lastInputGapOkAt = Date.now();
        return;
      }
      await delayMs(80);
    }
    throw new Error(
      this.#offscreen
        ? "HUMAN_INPUT_ACTIVE: player is actively typing on the keyboard; paused action to avoid interrupting input"
        : "HUMAN_INPUT_ACTIVE: player is actively using mouse or keyboard; paused action to avoid fighting for control",
    );
  }

  /** Re-reads native window bounds after pointer glide and throws `WINDOW_CHANGED` if moved/resized/closed. */
  async #verifyWindowUnchanged(before: PlaytestBounds): Promise<void> {
    // Off-edge staged windows are managed by OhMyGame and validated in O(1) inside `perform_act`.
    if (this.#offscreen) return;
    const info = await this.#transport.request<{ window?: PlaytestWindowInfo | null }>({ cmd: "window_info", windowId: this.windowId }, 3_000);
    if (!info.window) throw new Error("WINDOW_CHANGED: target window closed");
    const after = info.window.bounds;
    this.#updateBounds(after);
    if (
      Math.abs(after.x - before.x) > WINDOW_DRIFT_TOLERANCE_PX ||
      Math.abs(after.y - before.y) > WINDOW_DRIFT_TOLERANCE_PX ||
      Math.abs(after.width - before.width) > WINDOW_DRIFT_TOLERANCE_PX ||
      Math.abs(after.height - before.height) > WINDOW_DRIFT_TOLERANCE_PX
    ) {
      throw new Error("WINDOW_CHANGED: target window moved or resized during pointer glide");
    }
  }

  async #preparePointer(action: string, xPx: number, yPx: number, token: number, label: string, toPx?: { x: number; y: number }): Promise<boolean> {
    const x = clamp01(xPx / this.width);
    const y = clamp01(yPx / this.height);
    this.#pointer = { x, y };
    this.#emitOp("prepare", action, {
      x,
      y,
      ...(toPx ? { toX: clamp01(toPx.x / this.width), toY: clamp01(toPx.y / this.height) } : {}),
      label,
    });
    if (this.#viewers.size > 0) {
      return this.#waitInterruptible(PREPARE_GLIDE_MS, token);
    }
    return !this.#stopped && this.#interruptSeq === token;
  }

  /** Maps coordinates from the last screenshot size observed by the AI into the current (possibly docked/resized) window size. */
  #mapObservedPoint(x: number, y: number): { x: number; y: number } {
    const sx = this.#lastObservedSize.width > 0 ? this.width / this.#lastObservedSize.width : 1;
    const sy = this.#lastObservedSize.height > 0 ? this.height / this.#lastObservedSize.height : 1;
    return {
      x: Math.max(0, Math.min(this.width, Math.round(x * sx))),
      y: Math.max(0, Math.min(this.height, Math.round(y * sy))),
    };
  }

  async #runStep(step: InteractiveStep, token: number): Promise<void> {
    const beforeBounds = { ...this.#bounds };
    switch (step.kind) {
      case "wait":
        this.#emitOp("submit", "wait", { label: step.raw });
        await this.#waitInterruptible(step.ms, token);
        return;
      case "shot":
        this.#emitOp("submit", "shot", { label: step.raw });
        await this.#captureShot();
        return;
      case "click": {
        const pt = this.#mapObservedPoint(step.x, step.y);
        this.#emitOp("submit", "click", { label: step.raw });
        await this.#waitForInputGap(token);
        if (!(await this.#preparePointer("click", pt.x, pt.y, token, step.raw))) return;
        await this.#verifyWindowUnchanged(beforeBounds);
        this.#pointerPx = pt;
        await this.#transport.request({ cmd: "act", windowId: this.windowId, op: { kind: "click", x: pt.x, y: pt.y } });
        return;
      }
      case "move": {
        const pt = this.#mapObservedPoint(step.x, step.y);
        this.#emitOp("submit", "move", { label: step.raw });
        await this.#waitForInputGap(token);
        if (!(await this.#preparePointer("move", pt.x, pt.y, token, step.raw))) return;
        await this.#verifyWindowUnchanged(beforeBounds);
        this.#pointerPx = pt;
        await this.#transport.request({ cmd: "act", windowId: this.windowId, op: { kind: "mousemove", x: pt.x, y: pt.y } });
        return;
      }
      case "moveRel": {
        this.#emitOp("submit", "move_rel", { label: step.raw });
        await this.#waitForInputGap(token);
        const sx = this.#pointerPx.x || this.width / 2;
        const sy = this.#pointerPx.y || this.height / 2;
        if (!(await this.#preparePointer("move_rel", sx, sy, token, step.raw, { x: sx + step.dx, y: sy + step.dy }))) return;
        await this.#verifyWindowUnchanged(beforeBounds);
        await this.#transport.request({ cmd: "act", windowId: this.windowId, op: { kind: "move_rel", dx: step.dx, dy: step.dy, steps: step.steps } });
        return;
      }
      case "drag": {
        const p1 = this.#mapObservedPoint(step.x1, step.y1);
        const p2 = this.#mapObservedPoint(step.x2, step.y2);
        this.#emitOp("submit", "drag", { label: step.raw });
        await this.#waitForInputGap(token);
        if (!(await this.#preparePointer("drag", p1.x, p1.y, token, step.raw, p2))) return;
        await this.#verifyWindowUnchanged(beforeBounds);
        this.#heldButtons.add("left");
        try {
          await this.#transport.request({ cmd: "act", windowId: this.windowId, op: { kind: "drag", x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y } });
          this.#pointerPx = p2;
          this.#pointer = { x: clamp01(p2.x / this.width), y: clamp01(p2.y / this.height) };
        } finally {
          this.#heldButtons.delete("left");
        }
        return;
      }
      case "press": {
        this.#emitOp("submit", "press", { label: step.raw });
        await this.#waitForInputGap(token);
        for (const k of step.keys) this.#heldKeys.add(k);
        this.#emitOp("submit", "press", { label: step.raw });
        try {
          await this.#transport.request({ cmd: "act", windowId: this.windowId, op: { kind: "press", keys: step.keys } });
        } finally {
          for (const k of step.keys) this.#heldKeys.delete(k);
        }
        return;
      }
      case "hold": {
        this.#emitOp("submit", "hold", { label: step.raw });
        await this.#waitForInputGap(token);
        const pressed: string[] = [];
        try {
          for (const k of step.keys) {
            await this.#transport.request({ cmd: "act", windowId: this.windowId, op: { kind: "keydown", key: k } });
            this.#heldKeys.add(k);
            pressed.push(k);
          }
          this.#emitOp("submit", "hold", { label: step.raw });
          await this.#waitInterruptible(step.ms, token);
        } finally {
          for (const k of pressed.reverse()) {
            if (this.#heldKeys.delete(k)) await this.#transport.request({ cmd: "act", windowId: this.windowId, op: { kind: "keyup", key: k } }).catch(() => {});
          }
        }
        return;
      }
      case "keyDown":
        this.#emitOp("submit", "key_down", { label: step.raw });
        await this.#waitForInputGap(token);
        await this.#transport.request({ cmd: "act", windowId: this.windowId, op: { kind: "keydown", key: step.key } });
        this.#heldKeys.add(step.key);
        this.#emitOp("submit", "key_down", { label: step.raw });
        return;
      case "keyUp":
        this.#heldKeys.delete(step.key);
        this.#emitOp("submit", "key_up", { label: step.raw });
        await this.#transport.request({ cmd: "act", windowId: this.windowId, op: { kind: "keyup", key: step.key } });
        return;
      case "type":
        this.#emitOp("submit", "type", { label: step.raw });
        await this.#waitForInputGap(token);
        await this.#transport.request({ cmd: "act", windowId: this.windowId, op: { kind: "type", text: step.text } });
        return;
      default:
        throw new Error(`Step "${step.raw}" uses DOM selectors which are only supported in web playtest sessions; use pixel coordinates for native windows.`);
    }
  }

  #buildObservation(screenshot?: string, stoppedAt?: string): PlaySessionObservation {
    // Match dsh's `CuaCoordinates`: coordinates in subsequent `act` calls refer to the delivered screenshot's pixel dimensions.
    const observed = screenshot ? this.#lastShotSize : { width: this.width, height: this.height };
    this.#lastObservedSize = { ...observed };
    return {
      sessionId: this.id,
      status: this.#status,
      url: this.url,
      title: this.#title,
      width: observed.width,
      height: observed.height,
      ...(screenshot ? { screenshot } : {}),
      elements: [],
      elementsDiff: [],
      elementsIsDiff: false,
      newErrors: [],
      newConsole: [],
      newFailedRequests: [],
      totalErrors: this.#report.errors.length,
      nudges: this.#pendingNudges.splice(0),
      ...(stoppedAt ? { stoppedAt } : {}),
      stepsExecuted: this.#stepsExecuted,
      thinkPause: false,
    };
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
