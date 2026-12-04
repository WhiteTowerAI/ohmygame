// The canvas (M6 task 8): `canvas_board` reads OhMyGame's canvas files as the legacy daemon writes them, and
// `canvas.changed` follows them, whoever writes.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";

import { canvasModule, startEngine, type RunningEngine } from "../packages/engine/src/index.ts";
import { EngineCallError, EngineClient } from "../packages/client/src/index.ts";
import type { CanvasBoardData, CanvasChangedEvent, EngineEvent } from "../packages/protocol/src/index.ts";

let temp: string;
let project: string;
let engine: RunningEngine;
let client: EngineClient;

const BOARD = "93066d28-cfbc-4c22-a8b1-41644c5eacfd";
const write = (file: string, value: unknown) => {
  mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
  writeFileSync(path.join(project, file), typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
};
const image = (id: string, title: string, assetId?: string) => ({
  id,
  type: "image",
  position: { x: 96, y: 96 },
  title,
  data: { prompt: title, images: [], model: { provider: "codex-cli", id: "codex-image" }, params: { resolution: "1K", aspectRatio: "1:1" }, ...(assetId ? { assetId } : {}) },
});
const job = (id: string, nodeId: string, status: string, createdAt: string, extra: Record<string, unknown> = {}) =>
  write(`.ohmygame/jobs/${id}.json`, { id, toolId: "generate-image", createdAt, status, context: { projectId: "p", boardId: BOARD, nodeId }, ...extra });

/** A canvas as the legacy daemon left it after an H9 run: two images on a board, one made, one failing. */
function seed() {
  write("canvas/index.json", { version: 1, boards: [{ id: BOARD, name: "Untitled" }, { id: "second", name: "Levels" }], documents: [] });
  write(`canvas/boards/${BOARD}.json`, {
    version: 2,
    viewport: { width: 1280, height: 720 },
    nodes: [image("ship", "Player ship", "asset-ship"), image("enemy", "Enemy ship"), { id: "note", type: "text", position: { x: 0, y: 400 }, width: 240, height: 120, data: { text: "Enemies come down" } }],
    edges: [{ id: "e1", source: "note", target: "enemy" }],
  });
  write(".ohmygame/assets.json", { version: 2, assets: { "asset-ship": { name: "ship.png", path: ".ohmygame/media/generated/ship.png", origin: "generated" }, unrelated: { name: "x.png", path: "x.png" } } });
  job("j1", "ship", "failed", "2026-12-04T14:44:00.000Z", { error: "first try failed" });
  job("j0", "ship", "succeeded", "2026-12-04T14:40:00.000Z", { run: { files: [{ assetId: "asset-ship-1" }] } });
  job("j2", "ship", "succeeded", "2026-12-04T14:45:00.000Z", { run: { files: [{ assetId: "asset-ship" }] } });
  job("j3", "enemy", "failed", "2026-12-04T14:46:00.000Z", { error: "The model refused" });
  write(".ohmygame/jobs/other-board.json", { id: "x", status: "running", createdAt: "2026-12-04T15:00:00.000Z", context: { boardId: "second", nodeId: "ship" } });
}

beforeEach(async () => {
  temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-canvas-")));
  project = path.join(temp, "game");
  mkdirSync(project);
  writeFileSync(path.join(project, "ohmygame.json"), "{}\n");
  engine = await startEngine({ home: path.join(temp, "home"), modules: [canvasModule()] });
  client = new EngineClient({ url: engine.url, token: engine.token, cwd: project });
});

afterEach(async () => {
  await engine.close();
  rmSync(temp, { recursive: true, force: true });
});

const board = async (input: Record<string, unknown> = {}) => {
  const result = await client.run("canvas_board", input);
  return { text: result.text, data: result.data as CanvasBoardData };
};

test("reads a board whole: nodes, lines, the files they made, their latest runs and versions", async () => {
  seed();
  const { text, data } = await board();
  expect(data.boards).toEqual([
    { id: BOARD, name: "Untitled" },
    { id: "second", name: "Levels" },
  ]);
  expect(data.board?.nodes.map((node) => `${node.type}:${node.id}`)).toEqual(["image:ship", "image:enemy", "text:note"]);
  expect(data.board?.nodes[2]).toMatchObject({ width: 240, height: 120, data: { text: "Enemies come down" } });
  expect(data.board?.edges).toEqual([{ id: "e1", source: "note", target: "enemy" }]);
  // Only the files this board's nodes made.
  expect(data.assets).toEqual({ "asset-ship": { path: ".ohmygame/media/generated/ship.png", name: "ship.png" } });
  expect(data.runs).toEqual({
    ship: { status: "succeeded", at: "2026-12-04T14:45:00.000Z" },
    enemy: { status: "failed", at: "2026-12-04T14:46:00.000Z", error: "The model refused" },
  });
  // What the successful runs made, oldest first; the failed ones made nothing.
  expect(data.versions).toEqual({
    ship: [
      { assetId: "asset-ship-1", at: "2026-12-04T14:40:00.000Z" },
      { assetId: "asset-ship", at: "2026-12-04T14:45:00.000Z" },
    ],
  });
  expect(data.issues).toEqual([]);
  expect(text).toBe(`Board ${BOARD} "Untitled": 3 nodes, 1 line.\nOther boards: second "Levels".\n\`omg canvas read\` summarizes it for working on it; \`--json\` gives every node.`);

  const second = await board({ board: "second" });
  expect(second.data.board).toEqual({ id: "second", name: "Levels", nodes: [], edges: [] });
});

test("no canvas yet, an unknown board, and files it can't read", async () => {
  const empty = await board();
  expect(empty.data).toEqual({ boards: [], assets: {}, runs: {}, versions: {}, issues: [] });
  expect(empty.text).toContain("This project has no canvas yet.");

  seed();
  const missing = await client.run("canvas_board", { board: "nope" }).catch((cause: EngineCallError) => cause.body);
  expect(missing).toMatchObject({ code: "not_found", message: `The canvas has no board nope; its boards: ${BOARD}, second.` });

  // A newer board and a broken registry: what can be read still is, and the problems are said.
  write(`canvas/boards/${BOARD}.json`, { version: 3, viewport: { width: 1280, height: 720 }, nodes: [image("ship", "Player ship", "asset-ship"), "junk"], edges: [] });
  write(".ohmygame/assets.json", "{ not json");
  const odd = await board();
  expect(odd.data.board?.nodes.map((node) => node.id)).toEqual(["ship"]);
  expect(odd.data.assets).toEqual({});
  expect(odd.data.issues).toEqual([
    `canvas/boards/${BOARD}.json is version 3, from a newer OhMyGame; some of it may be missing here.`,
    ".ohmygame/assets.json can't be read (not valid JSON).",
  ]);

  write("canvas/index.json", "[]");
  expect((await board()).data).toMatchObject({ boards: [], issues: ["canvas/index.json can't be read (not a canvas index)."] });
});

test("canvas.changed follows the files after a read, whoever writes them", async () => {
  seed();
  await board();
  const events: CanvasChangedEvent[] = [];
  const controller = new AbortController();
  const listening = (async () => {
    try {
      for await (const event of client.events({ signal: controller.signal }) as AsyncIterable<EngineEvent>) if (event.type === "canvas.changed") events.push(event.data as CanvasChangedEvent);
    } catch {
      // Aborted.
    }
  })();
  const until = async (count: number) => {
    for (let tries = 0; tries < 300 && events.length < count; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events).toHaveLength(count);
  };
  // macOS replays the seed's writes to a new watcher; those aren't this test's.
  await new Promise((resolve) => setTimeout(resolve, 300));
  events.length = 0;

  // One board's file: the event names it, once for a burst of writes.
  for (const title of ["a", "b", "c"]) write(`canvas/boards/${BOARD}.json`, { version: 2, viewport: { width: 1280, height: 720 }, nodes: [image("ship", title)], edges: [] });
  await until(1);
  expect(events[0]).toEqual({ project, board: BOARD });

  // A generation finishing: any board may show it.
  job("j4", "enemy", "succeeded", "2026-12-04T14:47:00.000Z");
  await until(2);
  expect(events[1]).toEqual({ project });

  // Files that aren't the canvas's say nothing, nor OhMyGame's temporary files before they're renamed.
  write("index.html", "<p>hi</p>");
  write(`canvas/boards/${BOARD}.json.0b1c.tmp`, "{}");
  write(".ohmygame/chats/x.jsonl", "{}\n");
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(events).toHaveLength(2);
  controller.abort();
  await listening;
});
