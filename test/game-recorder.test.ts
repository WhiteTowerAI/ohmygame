import { existsSync, readFileSync } from "node:fs";
import { Writable } from "node:stream";
import { dirname } from "node:path";
import { rm } from "node:fs/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GAME_RECORDING_MAX_BYTES, gameRecordingFileName, type GameRecordingSaved } from "../src/shared/game-recording.js";
import type { GameRecordingFile } from "../src/desktop/game-recorder.js";

const electron = vi.hoisted(() => {
  const state = {
    hosts: [] as FakeHost[],
    channels: new Map<string, (event: { sender: { id: number } }, value: unknown) => void | Promise<void>>(),
    displayHandler: undefined as undefined | ((request: { frame?: unknown }, callback: (streams: unknown) => void) => void),
    /** What the page does when told to start. */
    onStart: (() => ({ mediaType: "video/mp4", extension: "mp4" })) as () => unknown,
    /** Replaces the file being written. */
    sink: undefined as undefined | (() => unknown),
    /** How loading the page goes. */
    onLoad: (async () => {}) as () => Promise<void>,
    /** Whether the page answers when told to stop. */
    answersStop: true,
    nextId: 1,
  };
  class FakeContents {
    readonly id = state.nextId++;
    readonly handlers = new Map<string, () => void>();
    setWindowOpenHandler = vi.fn();
    on = vi.fn((name: string, handler: () => void) => { this.handlers.set(name, handler); });
    executeJavaScript = vi.fn(async (script: string) => {
      if (script.startsWith("window.startRecording")) return state.onStart();
      if (script === "window.stopRecording()" && state.answersStop) state.channels.get("ohmygame:game-recorder-finished")!({ sender: { id: this.id } }, 7.5);
      return undefined;
    });
  }
  class FakeHost {
    readonly webContents = new FakeContents();
    readonly options: Record<string, any>;
    destroyed = false;
    loadURL = vi.fn(() => state.onLoad());
    destroy = vi.fn(() => { this.destroyed = true; });
    isDestroyed = () => this.destroyed;
    constructor(options: Record<string, any>) {
      this.options = options;
      state.hosts.push(this);
    }
  }
  return { state, FakeHost };
});

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, createWriteStream: (file: string) => electron.state.sink?.() ?? fs.createWriteStream(file) };
});
vi.mock("electron", () => ({
  BrowserWindow: electron.FakeHost,
  ipcMain: {
    on: (channel: string, listener: (event: { sender: { id: number } }, value: unknown) => void) => electron.state.channels.set(channel, listener),
    handle: (channel: string, listener: (event: { sender: { id: number } }, value: unknown) => Promise<void>) => electron.state.channels.set(channel, listener),
  },
  session: { fromPartition: () => ({ setDisplayMediaRequestHandler: (handler: typeof electron.state.displayHandler) => { electron.state.displayHandler = handler; } }) },
  webContents: { fromFrame: (frame: { contents?: unknown }) => frame.contents },
}));

import { GameRecorder } from "../src/desktop/game-recorder.js";

const { state } = electron;
function target() {
  const listeners = new Map<string, () => void>();
  return {
    mainFrame: { name: "game frame" },
    destroyed: false,
    isDestroyed() { return this.destroyed; },
    once: vi.fn((name: string, listener: () => void) => { listeners.set(name, listener); }),
    removeListener: vi.fn(),
    fire: (name: string) => listeners.get(name)?.(),
  };
}
function recorder(save: (file: GameRecordingFile, projectId: string) => Promise<never> | Promise<GameRecordingSaved> = async (file, projectId) => {
  saved.push({ ...file, projectId, contents: readFileSync(file.path).toString() });
  return { path: "game.mp4", name: "game.mp4", duration: file.duration, bytes: file.bytes };
}, onSaving?: (id: string) => void) {
  return new GameRecorder({ hostUrl: "file:///game-recorder.html", preloadPath: "/preload.cjs", save, ...(onSaving ? { onSaving } : {}) });
}
const saved: (GameRecordingFile & { projectId: string; contents: string })[] = [];
const options = { title: "Game", maxSeconds: 60, projectId: "forest" };
const send = (channel: string, id: number, value: unknown) => state.channels.get(`ohmygame:game-recorder-${channel}`)!({ sender: { id } }, value);

beforeEach(() => {
  state.hosts.length = 0;
  saved.length = 0;
  state.onStart = () => ({ mediaType: "video/mp4", extension: "mp4" });
  state.onLoad = async () => {};
  state.sink = undefined;
  state.answersStop = true;
});

describe("game recorder", () => {
  it("writes what the page sends to a file, saves it, and cleans up", async () => {
    const onSaving = vi.fn();
    const game = recorder(undefined, onSaving);
    const { outcome } = await game.start("project", target() as never, options);
    const host = state.hosts[0]!;
    expect(host.options).toMatchObject({ show: false, webPreferences: { preload: "/preload.cjs", sandbox: true, contextIsolation: true, backgroundThrottling: false } });
    expect(game.isRecording("project")).toBe(true);
    send("chunk", host.webContents.id, new TextEncoder().encode("first,"));
    send("chunk", host.webContents.id, new TextEncoder().encode("second"));
    game.stop("project");
    game.stop("project");
    await expect(outcome).resolves.toEqual({ path: "game.mp4", name: "game.mp4", duration: 7.5, bytes: 12 });
    expect(saved[0]).toMatchObject({ projectId: "forest", title: "Game", duration: 7.5, bytes: 12, mediaType: "video/mp4", extension: "mp4", contents: "first,second" });
    expect(onSaving).toHaveBeenCalledOnce();
    expect(host.destroyed).toBe(true);
    expect(game.isRecording("project")).toBe(false);
    expect(existsSync(saved[0]!.path)).toBe(false);
  });

  it("acknowledges a chunk only after its disk write and reports a failed write", async () => {
    let finishWrite!: (error?: Error) => void;
    state.sink = () => new Writable({ write: (_chunk, _encoding, done) => { finishWrite = done; } });
    const game = recorder();
    const { outcome } = await game.start("slow-disk", target() as never, options);
    const id = state.hosts[0]!.webContents.id;
    const write = () => send("chunk", id, Uint8Array.of(1));
    let acknowledged = false;
    const first = Promise.resolve(write()).then(() => { acknowledged = true; });
    await Promise.resolve();
    expect(acknowledged).toBe(false);
    finishWrite();
    await first;
    const failed = expect(write()).rejects.toThrow("Disk full");
    const stopped = expect(outcome).rejects.toThrow("Disk full");
    finishWrite(new Error("Disk full"));
    await Promise.all([failed, stopped]);
    expect(game.isRecording("slow-disk")).toBe(false);
  });

  it("captures only the game it was asked to, for only its own page", async () => {
    const game = recorder();
    const played = target();
    const { outcome } = await game.start("project", played as never, options);
    const callback = vi.fn();
    state.displayHandler!({ frame: { contents: state.hosts[0]!.webContents } }, callback);
    expect(callback).toHaveBeenCalledWith({ video: played.mainFrame, audio: played.mainFrame, enableLocalEcho: true });
    for (const frame of [{ contents: { id: 9999 } }, undefined]) {
      const refused = vi.fn();
      state.displayHandler!({ frame }, refused);
      expect(refused).toHaveBeenCalledWith(null);
    }
    game.stop("project");
    await outcome;
  });

  it("ignores pieces from any other page", async () => {
    const game = recorder();
    const { outcome } = await game.start("project", target() as never, options);
    send("chunk", 9999, new TextEncoder().encode("not ours"));
    send("finished", 9999, 1);
    send("failed", 9999, "not ours");
    expect(game.isRecording("project")).toBe(true);
    game.stop("project");
    await expect(outcome).resolves.toMatchObject({ bytes: 0, duration: 7.5 });
  });

  it("stops by itself at its time limit", async () => {
    const game = recorder();
    const { outcome } = await game.start("project", target() as never, { ...options, maxSeconds: 0.01 });
    await expect(outcome).resolves.toMatchObject({ path: "game.mp4" });
    expect(game.isRecording("project")).toBe(false);
  });

  it.each([0, 1])("stops at the Library boundary with %i bytes of overshoot", async (overshoot) => {
    // Exercise the production limit without writing 190 MiB to a CI runner's disk.
    // The file-content and failed-write cases above still exercise disk ownership.
    let written = 0;
    state.sink = () => new Writable({ write: (chunk, _encoding, done) => { written += chunk.length; done(); } });
    const game = recorder(async (file) => ({ path: "game.mp4", name: "game.mp4", duration: file.duration, bytes: file.bytes }));
    const { outcome } = await game.start("project", target() as never, options);
    const host = state.hosts[0]!;
    const chunk = new Uint8Array(1024 * 1024);
    for (let remaining = GAME_RECORDING_MAX_BYTES - 1; remaining > 0;) {
      const length = Math.min(remaining, chunk.length);
      await send("chunk", host.webContents.id, chunk.subarray(0, length));
      remaining -= length;
    }
    expect(written).toBe(GAME_RECORDING_MAX_BYTES - 1);
    expect(game.isRecording("project")).toBe(true);
    expect(host.webContents.executeJavaScript).not.toHaveBeenCalledWith("window.stopRecording()");
    await send("chunk", host.webContents.id, chunk.subarray(0, 1 + overshoot));
    await expect(outcome).resolves.toMatchObject({ bytes: GAME_RECORDING_MAX_BYTES + overshoot });
    expect(written).toBe(GAME_RECORDING_MAX_BYTES + overshoot);
    expect(host.webContents.executeJavaScript.mock.calls.filter(([script]) => script === "window.stopRecording()")).toHaveLength(1);
    expect(game.isRecording("project")).toBe(false);
    expect(host.destroyed).toBe(true);
  });

  it("keeps what was recorded when the game closes", async () => {
    const game = recorder();
    const played = target();
    const { outcome } = await game.start("project", played as never, options);
    played.fire("destroyed");
    await expect(outcome).resolves.toMatchObject({ path: "game.mp4" });
  });

  it("accepts a recording the page finished by itself", async () => {
    const onSaving = vi.fn();
    const game = recorder(undefined, onSaving);
    const { outcome } = await game.start("project", target() as never, options);
    send("finished", state.hosts[0]!.webContents.id, 3);
    await expect(outcome).resolves.toMatchObject({ path: "game.mp4" });
    expect(onSaving).toHaveBeenCalledOnce();
  });

  it("reports a failed recording and leaves nothing behind", async () => {
    const save = vi.fn();
    const game = recorder(save);
    const { outcome } = await game.start("project", target() as never, options);
    send("failed", state.hosts[0]!.webContents.id, "The encoder stopped.");
    await expect(outcome).rejects.toThrow("The encoder stopped.");
    expect(save).not.toHaveBeenCalled();
    expect(state.hosts[0]!.destroyed).toBe(true);
    expect(game.isRecording("project")).toBe(false);
  });

  it("doesn't save a file whose last write failed", async () => {
    state.sink = () => new Writable({ write: (_chunk, _encoding, done) => done(), final: (done) => done(new Error("The disk is full.")) });
    const save = vi.fn();
    const game = recorder(save);
    const { outcome } = await game.start("project", target() as never, options);
    game.stop("project");
    await expect(outcome).rejects.toThrow("The disk is full.");
    expect(save).not.toHaveBeenCalled();
    expect(game.isRecording("project")).toBe(false);
  });

  it("gives up on a page that never finishes", async () => {
    state.answersStop = false;
    const game = recorder();
    const { outcome } = await game.start("project", target() as never, options);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      game.stop("project");
      vi.advanceTimersByTime(20_000);
    } finally { vi.useRealTimers(); }
    await expect(outcome).rejects.toThrow("could not be finished");
    expect(game.isRecording("project")).toBe(false);
  });

  it("can record again after failing to start, but not twice at once", async () => {
    const game = recorder();
    state.onStart = () => { throw new Error("No permission"); };
    await expect(game.start("project", target() as never, options)).rejects.toThrow("No permission");
    expect(state.hosts[0]!.destroyed).toBe(true);
    expect(game.isRecording("project")).toBe(false);
    state.onStart = () => ({ mediaType: "video/webm", extension: "webm" });
    const { outcome } = await game.start("project", target() as never, options);
    await expect(game.start("project", target() as never, options)).rejects.toThrow("already recording");
    game.stop("project");
    await outcome;
    expect(saved[0]).toMatchObject({ mediaType: "video/webm", extension: "webm" });
  });

  it("lets only one of two starts at once through", async () => {
    const game = recorder();
    const first = game.start("project", target() as never, options);
    await expect(game.start("project", target() as never, options)).rejects.toThrow("already recording");
    expect(state.hosts).toHaveLength(1);
    const { outcome } = await first;
    game.stop("project");
    await outcome;
  });

  it("finishes a recording stopped while it was still starting", async () => {
    let started!: (value: unknown) => void;
    state.onStart = () => new Promise((resolve) => { started = resolve; });
    const game = recorder();
    const starting = game.start("project", target() as never, options);
    await vi.waitFor(() => expect(started).toBeDefined());
    game.stop("project");
    const contents = state.hosts[0]!.webContents;
    expect(contents.executeJavaScript).not.toHaveBeenCalledWith("window.stopRecording()");
    started({ mediaType: "video/mp4", extension: "mp4" });
    const { outcome } = await starting;
    expect(contents.executeJavaScript).toHaveBeenCalledWith("window.stopRecording()");
    await expect(outcome).resolves.toMatchObject({ path: "game.mp4" });
  });

  it("gives up on a page that never starts", async () => {
    state.onStart = () => new Promise(() => {});
    const game = recorder();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const starting = game.start("project", target() as never, options);
      const failed = expect(starting).rejects.toThrow("could not be started");
      await vi.advanceTimersByTimeAsync(20_000);
      await failed;
    } finally { vi.useRealTimers(); }
    expect(state.hosts[0]!.destroyed).toBe(true);
    expect(game.isRecording("project")).toBe(false);
  });

  it("gives up on a page that never loads", async () => {
    state.onLoad = () => new Promise(() => {});
    const game = recorder();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const failed = expect(game.start("project", target() as never, options)).rejects.toThrow("could not be started");
      await vi.advanceTimersByTimeAsync(20_000);
      await failed;
    } finally { vi.useRealTimers(); }
    expect(game.isRecording("project")).toBe(false);
  });

  it("abandons a recording still starting when the app closes", async () => {
    state.onLoad = () => new Promise(() => {});
    const game = recorder();
    const starting = game.start("project", target() as never, options);
    game.close();
    await expect(starting).rejects.toThrow("closed while recording");
    expect(state.hosts[0]!.destroyed).toBe(true);
    expect(game.isRecording("project")).toBe(false);
  });

  it("holds the recording until it is saved", async () => {
    let finishSave!: (value: GameRecordingSaved) => void;
    const save = vi.fn((_file: GameRecordingFile) => new Promise<GameRecordingSaved>((resolve) => { finishSave = resolve; }));
    const game = recorder(save);
    const { outcome } = await game.start("project", target() as never, options);
    const host = state.hosts[0]!;
    send("chunk", host.webContents.id, new TextEncoder().encode("play"));
    game.stop("project");
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    // Its window keeps the app alive, and a new recording can't overlap the old one's result.
    expect(host.destroyed).toBe(false);
    expect(game.isRecording("project")).toBe(true);
    await expect(game.start("project", target() as never, options)).rejects.toThrow("already recording");
    send("chunk", host.webContents.id, new TextEncoder().encode("late"));
    finishSave({ path: "game.mp4", name: "game.mp4", duration: 1, bytes: 4 });
    await outcome;
    expect(save.mock.calls[0]![0]).toMatchObject({ bytes: 4 });
    expect(host.destroyed).toBe(true);
    expect(game.isRecording("project")).toBe(false);
  });

  it("refuses a game that has already closed", async () => {
    const closed = target();
    closed.destroyed = true;
    await expect(recorder().start("project", closed as never, options)).rejects.toThrow("no longer running");
    expect(state.hosts).toHaveLength(0);
  });

  it("abandons a recording still starting when the game closes", async () => {
    state.onStart = () => new Promise(() => {});
    const onSaving = vi.fn();
    const game = recorder(undefined, onSaving);
    const played = target();
    const starting = game.start("project", played as never, options);
    await vi.waitFor(() => expect(state.hosts).toHaveLength(1));
    played.destroyed = true;
    played.fire("destroyed");
    await expect(starting).rejects.toThrow("no longer running");
    expect(onSaving).not.toHaveBeenCalled();
    expect(state.hosts[0]!.destroyed).toBe(true);
    expect(game.isRecording("project")).toBe(false);
  });

  it("cancels display capture with null and aborts start when the target frame is gone", async () => {
    state.onStart = () => new Promise(() => {});
    const game = recorder();
    const played = target();
    (played.mainFrame as { isDestroyed?: () => boolean }).isDestroyed = () => true;
    const starting = game.start("project", played as never, options);
    await vi.waitFor(() => expect(state.hosts).toHaveLength(1));
    const callback = vi.fn();
    state.displayHandler!({ frame: { contents: state.hosts[0]!.webContents } }, callback);
    expect(callback).toHaveBeenCalledWith(null);
    await expect(starting).rejects.toThrow("no longer running");
    expect(state.hosts[0]!.destroyed).toBe(true);
    expect(game.isRecording("project")).toBe(false);
  });

  it("catches a synchronous display capture callback error and aborts start", async () => {
    state.onStart = () => new Promise(() => {});
    const game = recorder();
    const played = target();
    const starting = game.start("project", played as never, options);
    await vi.waitFor(() => expect(state.hosts).toHaveLength(1));
    const throwing = vi.fn(() => { throw new TypeError("video refers to a frame that has been destroyed"); });
    expect(() => state.displayHandler!({ frame: { contents: state.hosts[0]!.webContents } }, throwing)).not.toThrow();
    await expect(starting).rejects.toThrow("no longer running");
    expect(state.hosts[0]!.destroyed).toBe(true);
    expect(game.isRecording("project")).toBe(false);
  });

  it("keeps the file and says where when the Library can't take it", async () => {
    const game = recorder(async () => { throw new Error("The Library is full."); });
    const { outcome } = await game.start("project", target() as never, options);
    send("chunk", state.hosts[0]!.webContents.id, new TextEncoder().encode("play"));
    game.stop("project");
    const error = await outcome.catch((cause: Error) => cause) as Error;
    const kept = /still at (.+)\.$/.exec(error.message)?.[1];
    expect(error.message).toContain("The Library is full.");
    expect(readFileSync(kept!).toString()).toBe("play");
    await rm(dirname(kept!), { recursive: true });
  });

  it("abandons recordings when the app closes", async () => {
    const game = recorder();
    const { outcome } = await game.start("project", target() as never, options);
    game.close();
    await expect(outcome).rejects.toThrow("closed while recording");
    expect(state.hosts[0]!.destroyed).toBe(true);
  });
});

describe("recording file names", () => {
  const at = new Date(2026, 10, 2, 9, 5, 7);

  it("names a recording after its game and time", () => {
    expect(gameRecordingFileName("Zombie Farm", at, "mp4")).toBe("Zombie Farm 2026-11-02 09-05-07.mp4");
  });

  it("removes what a file name can't hold", () => {
    expect(gameRecordingFileName("../a:b*c?\n", at, "webm")).toBe("-a-b-c-- 2026-11-02 09-05-07.webm");
    expect(gameRecordingFileName("  ...  ", at, "mp4")).toBe("Game 2026-11-02 09-05-07.mp4");
    expect(gameRecordingFileName("x".repeat(500), at, "mp4")).toHaveLength(120 + " 2026-11-02 09-05-07.mp4".length);
  });
});
