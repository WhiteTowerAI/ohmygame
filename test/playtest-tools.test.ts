import { describe, expect, it, vi } from "vitest";
import { pluginGameCapabilities } from "../src/daemon/plugin-game-runtime.js";
import { createGameUseTool, previewUrl } from "../src/daemon/playtest-tools.js";
import { WEB_GAME_USE_CAPABILITIES, type GameRuntimeAdapter, type GameUseCapabilities, type PlaytestRequest, type PlaytestResult, type PlaytestSnapshot } from "../src/shared/playtest.js";

const snapshot: PlaytestSnapshot = {
  sessionId: "session-1",
  runtime: "web",
  capabilities: WEB_GAME_USE_CAPABILITIES,
  url: "http://127.0.0.1:43210/level-1",
  title: "Test Game",
  readyState: "complete",
  viewport: { width: 1280, height: 720 },
  elements: [],
  canvases: [{ index: 0, width: 1280, height: 720, box: { x: 0, y: 0, width: 1280, height: 720 }, visible: true }],
  logs: [],
  failedRequests: [],
  gameState: { scene: "level-1", score: 10 },
  bridgeCapabilities: ["snapshot", "reset"],
};

class FakeDriver implements GameRuntimeAdapter {
  available = true;
  readonly capabilities: GameUseCapabilities;
  readonly requests: PlaytestRequest[] = [];
  close = vi.fn();

  constructor(capabilities: GameUseCapabilities = WEB_GAME_USE_CAPABILITIES) {
    this.capabilities = capabilities;
  }

  async request(request: PlaytestRequest): Promise<PlaytestResult> {
    this.requests.push(request);
    if (request.operation === "capture") {
      return {
        operation: "capture",
        capture: {
          sessionId: request.sessionId,
          mediaType: "image/jpeg",
          data: Buffer.from("jpeg").toString("base64"),
          width: 1280,
          height: 720,
          analysis: { sampledPixels: 100, opaqueRatio: 1, luminanceMean: 80, luminanceVariance: 12, likelyBlank: false },
        },
      };
    }
    if (request.operation === "recordStart") return { operation: "recordStart", sessionId: request.sessionId, maxSeconds: 60 };
    if (request.operation === "recordStop") return { operation: "recordStop", sessionId: request.sessionId, recording: { path: ".ohmygame/media/imported/Agent playtest.mp4", name: "Agent playtest.mp4", duration: 12, bytes: 1000 } };
    if (request.operation === "close" || request.operation === "closeAll") return { operation: request.operation };
    if (request.operation === "captureFrame") {
      return {
        operation: "captureFrame",
        capture: {
          sessionId: request.sessionId,
          mediaType: "image/jpeg",
          data: Buffer.from("jpeg").toString("base64"),
          width: 1568,
          height: 882,
          source: "fresh-run",
          frame: request.frame + 180,
          sourceWidth: 1920,
          sourceHeight: 1080,
          notes: "Frame was still loading; a later one was kept.",
          analysis: { sampledPixels: 100, opaqueRatio: 1, luminanceMean: 80, luminanceVariance: 12, likelyBlank: false },
        },
      };
    }
    if (request.operation === "actTogether") {
      return {
        operation: "actTogether",
        snapshots: request.players.map((player) => ({ ...snapshot, sessionId: player.sessionId })),
        timing: { elapsedMs: 1010, players: request.players.map((player) => ({ sessionId: player.sessionId, elapsedMs: 1005 })) },
        ...(request.samples ? { samples: request.samples.map((atMs) => ({ atMs, states: Object.fromEntries(request.players.map((player) => [player.sessionId, { x: atMs }])) })) } : {}),
      };
    }
    return { operation: request.operation, snapshot };
  }
}

describe("game use tool", () => {
  it("uses a provider-compatible object schema at the function root", () => {
    const tool = createGameUseTool(new FakeDriver(), async () => ({ runtime: "web", url: "http://127.0.0.1:43210/" }));

    expect(tool.parameters.type).toBe("object");
    expect(tool.parameters).not.toHaveProperty("anyOf");
    expect(tool.parameters.required).toContain("operation");
  });

  const operations = (tool: ReturnType<typeof createGameUseTool>) =>
    (tool.parameters.properties.operation as unknown as { anyOf: { const: string }[] }).anyOf.map((item) => item.const);

  it("offers the web runtime its tool as before and an outside agent's catalog every operation", () => {
    const web = createGameUseTool(new FakeDriver(), async () => ({ runtime: "web", url: "http://127.0.0.1:43210/" }));
    expect(operations(web)).toEqual(["open", "inspect", "act", "actTogether", "capture", "recordStart", "recordStop", "close"]);
    expect(web.parameters.properties.players).toMatchObject({ minItems: 2, maxItems: 4 });
    expect(web.parameters.properties.samples).toMatchObject({ maxItems: 5 });
    expect(web.parameters.properties).not.toHaveProperty("frame");
    const catalog = createGameUseTool(new FakeDriver(), async () => ({ runtime: "web", url: "http://127.0.0.1:43210/" }), { catalog: true });
    expect(operations(catalog)).toContain("captureFrame");
    expect(catalog.parameters.properties.frame).toMatchObject({ minimum: 1, maximum: 100_000 });
  });

  it("offers a plugin's runtime only what it declares, and refuses the rest before asking it", async () => {
    const driver = new FakeDriver(pluginGameCapabilities({ operations: ["captureFrame"], maxFrame: 600 }));
    const tool = createGameUseTool(driver, async () => ({ runtime: "plugin", provider: "ohmygame/maker:maker", projectPath: "/game" }), { maxFrame: 600 });
    expect(operations(tool)).toEqual(["open", "captureFrame", "close"]);
    expect(tool.parameters.properties.frame).toMatchObject({ minimum: 1, maximum: 600 });
    expect(tool.parameters.properties).not.toHaveProperty("actions");
    expect(tool.parameters.properties).not.toHaveProperty("players");
    expect(tool.parameters.properties).not.toHaveProperty("path");
    expect(tool.promptGuidelines?.join(" ")).toContain("runs the game again from its start");
    for (const operation of ["capture", "inspect", "act", "actTogether", "recordStart"] as const)
      await expect(tool.execute(operation, { operation, sessionId: "session-1" }, undefined, undefined, {} as never)).rejects.toThrow(/does not (support|record)/);
    await expect(tool.execute("frameless", { operation: "captureFrame", sessionId: "session-1" }, undefined, undefined, {} as never)).rejects.toThrow("frame is required");
    expect(driver.requests).toHaveLength(0);

    // A plugin's game opens at its own size unless asked for another.
    await tool.execute("open", { operation: "open" }, undefined, undefined, {} as never);
    expect(driver.requests[0]).toEqual({ operation: "open", target: { runtime: "plugin", provider: "ohmygame/maker:maker", projectPath: "/game" } });
    const result = await tool.execute("frame", { operation: "captureFrame", sessionId: "session-1", frame: 120 }, undefined, undefined, {} as never);
    expect(driver.requests[1]).toEqual({ operation: "captureFrame", sessionId: "session-1", frame: 120 });
    expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({
      source: "fresh-run",
      frame: 300,
      sourceWidth: 1920,
      sourceHeight: 1080,
      notes: expect.stringContaining("still loading"),
    });
    expect(result.content[1]).toMatchObject({ type: "image", mimeType: "image/jpeg" });
  });

  it("offers a plugin's input as clicks at a point, without the web runtime's bridge", () => {
    const driver = new FakeDriver(pluginGameCapabilities({ operations: ["act", "capture"], input: ["pointer", "keyboard"] }));
    const tool = createGameUseTool(driver, async () => ({ runtime: "plugin", provider: "a/b:c", projectPath: "/game" }));
    expect(operations(tool)).toEqual(["open", "act", "capture", "close"]);
    const actions = (tool.parameters.properties.actions as unknown as { items: { anyOf: { properties: { type: { const: string }; target?: { properties: object } } }[] } }).items.anyOf;
    expect(actions.map((action) => action.properties.type.const)).toEqual(["click", "press", "wait"]);
    expect(Object.keys(actions[0]!.properties.target!.properties)).toEqual(["x", "y"]);
    expect(tool.parameters.properties).not.toHaveProperty("frame");
  });

  it("starts the current preview and opens a project-local route", async () => {
    const driver = new FakeDriver();
    const resolveOpenTarget = vi.fn(async () => ({ runtime: "web" as const, url: "http://127.0.0.1:43210/" }));
    const tool = createGameUseTool(driver, resolveOpenTarget);
    const signal = new AbortController().signal;

    const result = await tool.execute("open-1", {
      operation: "open",
      path: "/level-1?difficulty=hard",
      viewport: { width: 390, height: 844 },
    }, signal, undefined, {} as never);

    expect(resolveOpenTarget).toHaveBeenCalledExactlyOnceWith(signal);
    expect(driver.requests).toEqual([{
      operation: "open",
      target: { runtime: "web", url: "http://127.0.0.1:43210/level-1?difficulty=hard" },
      viewport: { width: 390, height: 844 },
    }]);
    expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining('"score":10') });
  });

  it("keeps the record complete when the model's text is limited", async () => {
    const elements = Array.from({ length: 90 }, (_, index) => ({ tag: "button", role: "button", name: `Button ${index}`, text: "", visible: true, disabled: false }));
    const large = { ...snapshot, elements } as unknown as PlaytestSnapshot;
    const driver = new FakeDriver();
    driver.request = async () => ({ operation: "inspect", snapshot: large });
    const tool = createGameUseTool(driver, async () => ({ runtime: "web", url: "http://127.0.0.1:43210/" }));

    const result = await tool.execute("inspect-1", { operation: "inspect", sessionId: "session-1" }, undefined, undefined, {} as never);

    expect(JSON.parse((result.content[0] as { text: string }).text).elements).toHaveLength(80);
    expect(result.details).toEqual({ playtest: large });
  });

  it("gives the model the snapshot without indentation and keeps the record complete", async () => {
    const spaced = {
      ...snapshot,
      elements: [{ tag: "button", role: "button", name: "Start  game", text: "Start\n  game", visible: true, disabled: false }],
      gameState: { note: "two  spaces\n  and a line break" },
    } as unknown as PlaytestSnapshot;
    const driver = new FakeDriver();
    driver.request = async () => ({ operation: "inspect", snapshot: spaced });
    const tool = createGameUseTool(driver, async () => ({ runtime: "web", url: "http://127.0.0.1:43210/" }));

    const result = await tool.execute("inspect-1", { operation: "inspect", sessionId: "session-1" }, undefined, undefined, {} as never);
    const text = (result.content[0] as { text: string }).text;

    expect(JSON.parse(text)).toEqual(spaced);
    expect(text).toBe(JSON.stringify(spaced));
    expect(result.details).toEqual({ playtest: spaced });
  });

  it("returns screenshots to the model as image content", async () => {
    const tool = createGameUseTool(new FakeDriver(), async () => ({ runtime: "web", url: "http://127.0.0.1:43210/" }));

    const result = await tool.execute("capture-1", {
      operation: "capture",
      sessionId: "session-1",
    }, undefined, undefined, {} as never);

    const analysis = { sampledPixels: 100, opaqueRatio: 1, luminanceMean: 80, luminanceVariance: 12, likelyBlank: false };
    expect(result.content).toEqual([
      { type: "text", text: JSON.stringify({ sessionId: "session-1", width: 1280, height: 720, analysis }) },
      { type: "image", data: Buffer.from("jpeg").toString("base64"), mimeType: "image/jpeg" },
    ]);
    expect(result.details).toEqual({
      playtestCapture: { sessionId: "session-1", mediaType: "image/jpeg", width: 1280, height: 720, analysis },
    });
  });

  it("refuses routes outside the current preview origin", () => {
    expect(() => previewUrl("http://127.0.0.1:43210/", "https://example.com/game"))
      .toThrow("current project preview");
  });

  it("fails clearly when the desktop driver disconnects", async () => {
    const driver = new FakeDriver();
    driver.available = false;
    const tool = createGameUseTool(driver, async () => ({ runtime: "web", url: "http://127.0.0.1:43210/" }));

    await expect(tool.execute("inspect-1", {
      operation: "inspect",
      sessionId: "session-1",
    }, undefined, undefined, {} as never)).rejects.toThrow("not available");
  });

  it("records a session on request and says where the file went", async () => {
    const driver = new FakeDriver();
    const tool = createGameUseTool(driver, async () => ({ runtime: "web", url: "http://127.0.0.1:43210/" }), { projectId: "forest" });
    const started = await tool.execute("record-1", { operation: "recordStart", sessionId: "session-1" }, undefined, undefined, {} as never);
    expect(started.content[0]).toMatchObject({ text: expect.stringContaining("\"maxSeconds\":60") });
    const stopped = await tool.execute("record-2", { operation: "recordStop", sessionId: "session-1" }, undefined, undefined, {} as never);
    expect(stopped.content[0]).toMatchObject({ text: expect.stringContaining("Saved the recording to the project: {\"path\":\".ohmygame/media/imported/") });
    expect(driver.requests).toEqual([{ operation: "recordStart", sessionId: "session-1", projectId: "forest" }, { operation: "recordStop", sessionId: "session-1" }]);
    await expect(tool.execute("record-3", { operation: "recordStart" }, undefined, undefined, {} as never)).rejects.toThrow("sessionId is required");
  });

  it("refuses to record on a runtime without video", async () => {
    const driver = new FakeDriver({ ...WEB_GAME_USE_CAPABILITIES, observation: ["screenshot"] });
    const tool = createGameUseTool(driver, async () => ({ runtime: "web", url: "http://127.0.0.1:43210/" }));
    await expect(tool.execute("record-1", { operation: "recordStart", sessionId: "session-1" }, undefined, undefined, {} as never)).rejects.toThrow("video");
    expect(driver.requests).toHaveLength(0);
  });

  it("validates fields required by session operations", async () => {
    const tool = createGameUseTool(new FakeDriver(), async () => ({ runtime: "web", url: "http://127.0.0.1:43210/" }));

    await expect(tool.execute("inspect-1", {
      operation: "inspect",
    }, undefined, undefined, {} as never)).rejects.toThrow("sessionId is required for inspect");
    await expect(tool.execute("act-1", {
      operation: "act",
      sessionId: "session-1",
    }, undefined, undefined, {} as never)).rejects.toThrow("actions are required for act");
  });

  it("starts several players' actions in one request and returns each player's state", async () => {
    const driver = new FakeDriver();
    const tool = createGameUseTool(driver, async () => ({ runtime: "web", url: "http://127.0.0.1:43210/" }));
    const players = [
      { sessionId: "player-a", actions: [{ type: "press" as const, key: "ArrowRight", duration: 1000 }] },
      { sessionId: "player-b", actions: [{ type: "press" as const, key: "ArrowLeft", duration: 1000 }] },
    ];

    const result = await tool.execute("together-1", { operation: "actTogether", players, samples: [500, 1000] }, undefined, undefined, {} as never);

    expect(driver.requests).toEqual([{ operation: "actTogether", players, samples: [500, 1000] }]);
    const text = JSON.parse((result.content[0] as { text: string }).text);
    expect(text.players.map((player: PlaytestSnapshot) => player.sessionId)).toEqual(["player-a", "player-b"]);
    expect(text.timing).toEqual({ elapsedMs: 1010, players: [{ sessionId: "player-a", elapsedMs: 1005 }, { sessionId: "player-b", elapsedMs: 1005 }] });
    expect(text.samples).toEqual([
      { atMs: 500, states: { "player-a": { x: 500 }, "player-b": { x: 500 } } },
      { atMs: 1000, states: { "player-a": { x: 1000 }, "player-b": { x: 1000 } } },
    ]);
    expect(result.details).toMatchObject({ playtests: [{ sessionId: "player-a" }, { sessionId: "player-b" }] });
    expect(tool.promptGuidelines?.join(" ")).toContain("actTogether");
  });

  it("asks actTogether for players with actions the runtime takes", async () => {
    const driver = new FakeDriver({ ...WEB_GAME_USE_CAPABILITIES, input: ["keyboard"] });
    const tool = createGameUseTool(driver, async () => ({ runtime: "web", url: "http://127.0.0.1:43210/" }));
    const press = { type: "press" as const, key: "ArrowUp" };

    await expect(tool.execute("together-1", { operation: "actTogether" }, undefined, undefined, {} as never)).rejects.toThrow("players are required");
    await expect(tool.execute("together-2", { operation: "actTogether", players: [{ sessionId: "a", actions: [press] }] }, undefined, undefined, {} as never)).rejects.toThrow("players are required");
    await expect(tool.execute("together-3", { operation: "actTogether", players: [{ sessionId: "a", actions: [press] }, { sessionId: "b", actions: [] }] }, undefined, undefined, {} as never)).rejects.toThrow("actions are required");
    await expect(tool.execute("together-4", {
      operation: "actTogether",
      players: [{ sessionId: "a", actions: [press] }, { sessionId: "b", actions: [{ type: "click", target: { x: 1, y: 1 } }] }],
    }, undefined, undefined, {} as never)).rejects.toThrow("does not support pointer input");
    // The schema lists each action's shape once, under actions; a player's actions are checked against it when called.
    await expect(tool.execute("together-5", {
      operation: "actTogether",
      players: [{ sessionId: "a", actions: [press] }, { sessionId: "b", actions: [{ type: "press" }] }],
    } as never, undefined, undefined, {} as never)).rejects.toThrow("Invalid actions for player b: /players/1/actions");
    expect(JSON.stringify(tool.parameters).split('"const":"press"')).toHaveLength(2);
    expect(driver.requests).toHaveLength(0);
    await tool.execute("together-6", {
      operation: "actTogether",
      players: [{ sessionId: "a", actions: [press] }, { sessionId: "b", actions: [{ type: "wait", milliseconds: "100" }] }],
    } as never, undefined, undefined, {} as never);
    expect(driver.requests).toEqual([{ operation: "actTogether", players: [{ sessionId: "a", actions: [press] }, { sessionId: "b", actions: [{ type: "wait", milliseconds: 100 }] }] }]);
  });

  it("rejects actions that the runtime does not advertise", async () => {
    const driver = new FakeDriver({ ...WEB_GAME_USE_CAPABILITIES, input: ["keyboard"], observation: ["screenshot"] });
    const tool = createGameUseTool(driver, async () => ({ runtime: "web", url: "http://127.0.0.1:43210/" }));

    await expect(tool.execute("act-unsupported", {
      operation: "act",
      sessionId: "session-1",
      actions: [{ type: "click", target: { x: 20, y: 20 } }],
    }, undefined, undefined, {} as never)).rejects.toThrow("does not support pointer input");
    expect(driver.requests).toHaveLength(0);
  });

  it("does not apply web preview paths to non-web targets", async () => {
    const driver = new FakeDriver({
      ...WEB_GAME_USE_CAPABILITIES,
      runtime: "godot",
      projectTypes: ["godot-game"],
    });
    const tool = createGameUseTool(driver, async () => ({ runtime: "godot", projectPath: "/tmp/game" }));

    await expect(tool.execute("open-godot-path", {
      operation: "open",
      path: "/level-1",
    }, undefined, undefined, {} as never)).rejects.toThrow("path is only supported by the web game runtime");
    expect(driver.requests).toHaveLength(0);
  });
});
