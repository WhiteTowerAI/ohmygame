// The canvas (M6 task 8, M8 task 5): `canvas_board` reads OhMyGame's canvas files as the app writes them,
// `canvas.changed` follows them, whoever writes, and `canvas edit` and `canvas read` work on them as the app does.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

test("a board's document nodes come with their documents' Markdown", async () => {
  write("canvas/index.json", { version: 1, boards: [{ id: BOARD, name: "Untitled" }], documents: [{ id: "design", title: "Design" }, { id: "gone", title: "Gone" }] });
  write("canvas/documents/design.md", "# Meteor Run\n\nDodge the rocks.");
  const doc = (id: string, documentId: string) => ({ id, type: "document", position: { x: 0, y: 0 }, data: { documentId } });
  write(`canvas/boards/${BOARD}.json`, { version: 2, viewport: { width: 1280, height: 720 }, nodes: [doc("d1", "design"), doc("d2", "gone"), doc("d3", "../escape")], edges: [] });
  expect((await board()).data.documents).toEqual({ design: { title: "Design", markdown: "# Meteor Run\n\nDodge the rocks." }, gone: { title: "Gone" } });

  // A new document, then each changed in place: its file and the index's title, which the node shows too.
  const made = await edit([{ op: "add", type: "document", id: "d4", title: "Plan", markdown: "# Plan" }]);
  expect(made.text).toContain('Added d4 (document "Plan")');
  const planId = file(`canvas/boards/${BOARD}.json`).nodes.find((node: { id: string }) => node.id === "d4").data.documentId;
  await edit([
    { op: "document", id: "d1", markdown: "# Meteor Run\n\nDodge the rocks. Grab the stars." },
    { op: "document", id: "d4", title: " Levels " },
    { op: "document", id: "d2", title: "Back", markdown: "Found again" },
  ]);
  expect(readFileSync(path.join(project, "canvas/documents/design.md"), "utf8")).toBe("# Meteor Run\n\nDodge the rocks. Grab the stars.");
  expect(readFileSync(path.join(project, `canvas/documents/${planId}.md`), "utf8")).toBe("# Plan");
  expect(file("canvas/index.json").documents).toEqual([{ id: "design", title: "Design" }, { id: "gone", title: "Back" }, { id: planId, title: "Levels" }]);
  const shown = await board();
  expect(shown.data.board!.nodes.find((node) => node.id === "d4")?.title).toBe("Levels");
  expect(shown.data.documents).toMatchObject({ design: { markdown: "# Meteor Run\n\nDodge the rocks. Grab the stars." }, gone: { title: "Back", markdown: "Found again" }, [planId]: { title: "Levels", markdown: "# Plan" } });
  await expect(edit([{ op: "document", id: "d1" }])).rejects.toMatchObject({ body: { message: expect.stringContaining("document takes a title, markdown or both") } });
  await expect(edit([{ op: "document", id: "d1", title: "  " }])).rejects.toMatchObject({ body: { message: expect.stringContaining("title is 1 to 200 characters") } });
  await expect(edit([{ op: "document", id: "d3", markdown: "x" }])).rejects.toMatchObject({ body: { message: expect.stringContaining("isn't a document node") } });
  await expect(edit([{ op: "update", id: "d1", markdown: "x" }])).rejects.toMatchObject({ body: { message: expect.stringContaining("update doesn't change markdown") } });

  // A very long one comes cut short, and says so: the page doesn't offer to edit it.
  write("canvas/documents/design.md", "x".repeat(250_000));
  const long = (await board()).data.documents.design!;
  expect(long.truncated).toBe(true);
  expect(long.markdown!.length).toBeLessThan(250_000);
});

test("no canvas yet, an unknown board, and files it can't read", async () => {
  const empty = await board();
  expect(empty.data).toEqual({ boards: [], assets: {}, runs: {}, versions: {}, documents: {}, issues: [] });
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

const file = (name: string) => JSON.parse(readFileSync(path.join(project, name), "utf8"));
const edit = (edits: unknown[], extra: Record<string, unknown> = {}) => client.run("canvas_edit", { edits, ...extra });

test("canvas edit makes the canvas as the app does and changes a board, all or none", async () => {
  writeFileSync(path.join(project, "hero.png"), "not really");
  const made = await edit([
    { op: "add", type: "text", id: "note", data: { text: "A knight in silver armour" } },
    { op: "add", type: "image", id: "hero", title: "Hero", data: { prompt: "pixel art", model: { provider: "pics", id: "paint" } } },
    { op: "connect", from: "note", to: "hero" },
    { op: "add", type: "asset", id: "ref", path: "hero.png" },
    { op: "connect", from: "ref", to: "hero" },
  ]);
  const index = file("canvas/index.json");
  expect(index).toMatchObject({ version: 1, boards: [{ name: "Untitled" }], documents: [] });
  const id = index.boards[0].id;
  expect(made.text).toBe(`Board ${id}: 5 edits applied.\nAdded note (text)\nAdded hero (image "Hero")\nAdded ref (asset)`);
  const board = file(`canvas/boards/${id}.json`);
  expect(board).toMatchObject({ id, version: 2, viewport: { width: 1280, height: 720 }, edges: [] });
  const hero = board.nodes.find((node: { id: string }) => node.id === "hero");
  // The app's defaults, what the edit gave, and what it reads.
  expect(hero.data).toEqual({ prompt: "pixel art", model: { provider: "pics", id: "paint" }, params: { resolution: "1K", aspectRatio: "1:1" }, images: [{ type: "node", nodeId: "ref" }], promptSource: { type: "node", nodeId: "note" } });
  // Laid out beside each other, as the app places nodes.
  expect(board.nodes.map((node: { position: { x: number } }) => node.position.x)).toEqual([96, 656, 1216]);
  const asset = board.nodes.find((node: { id: string }) => node.id === "ref").data;
  expect(asset.mediaType).toBe("image");
  expect(file(".ohmygame/assets.json").assets[asset.assetId]).toEqual({ name: "hero.png", path: "hero.png", origin: "workspace" });

  // One bad edit and none apply.
  const before = readFileSync(path.join(project, `canvas/boards/${id}.json`), "utf8");
  await expect(edit([{ op: "update", id: "hero", title: "Knight" }, { op: "update", id: "nope", title: "x" }])).rejects.toMatchObject({ body: { code: "invalid_input", message: "No edit was applied: The board has no node nope. Fix that edit and send the whole list again." } });
  await expect(edit([{ op: "add", type: "image", width: 300 }])).rejects.toMatchObject({ body: { message: expect.stringContaining("image nodes size to their content") } });
  await expect(edit([{ op: "connect", from: "note", to: "ref" }])).rejects.toMatchObject({ body: { message: expect.stringContaining("asset node can't read a text node") } });
  expect(readFileSync(path.join(project, `canvas/boards/${id}.json`), "utf8")).toBe(before);

  // Grouping, then removing the note: the image stops reading it and the group keeps what it held.
  await edit([{ op: "group", ids: ["hero", "ref"], name: "Characters", id: "chars" }, { op: "remove", id: "note" }]);
  const after = file(`canvas/boards/${id}.json`);
  expect(after.nodes.map((node: { id: string; parentId?: string }) => `${node.id}${node.parentId ? `<${node.parentId}` : ""}`)).toEqual(["chars", "hero<chars", "ref<chars"]);
  expect(after.nodes[1].data.promptSource).toBeUndefined();
  expect(after.nodes[0]).toMatchObject({ type: "group", data: { name: "Characters" }, width: expect.any(Number), height: expect.any(Number) });
  // Nothing but the canvas's own files was written, and no temporary file was left.
  expect(readdirSync(path.join(project, "canvas/boards"))).toEqual([`${id}.json`]);
  expect(existsSync(path.join(project, "canvas/documents"))).toBe(false);
});

test("canvas import puts files on a board: media as their nodes, Markdown as a document, all or none", async () => {
  const outside = path.join(temp, "dropped");
  mkdirSync(outside);
  writeFileSync(path.join(outside, "hero.png"), "png");
  writeFileSync(path.join(outside, "notes.md"), "# Plan\nA knight");
  writeFileSync(path.join(project, "jump.wav"), "wav");
  mkdirSync(path.join(project, ".ohmygame/media/imported"), { recursive: true });
  writeFileSync(path.join(project, ".ohmygame/media/imported/hero.png"), "an older hero");
  // A page's upload: kept under a made-up name, with its own name given.
  mkdirSync(path.join(temp, "home/uploads"), { recursive: true });
  const upload = path.join(temp, "home/uploads/0f1e.glb");
  writeFileSync(upload, "glb");

  const imported = await client.run("canvas_import", { files: [path.join(outside, "hero.png"), path.join(outside, "notes.md"), "jump.wav", upload], names: ["", "", "", "robot.glb"], x: 100, y: 50 });
  expect(imported.text).toMatch(/^Board [\w-]+: added 4 nodes\.\nAdded image-\w+ \(image "hero\.png"\)\nAdded document-\w+ \(document "notes\.md"\)\nAdded audio-\w+ \(audio "jump\.wav"\)\nAdded model-3d-\w+ \(model-3d "robot\.glb"\)$/);
  const { data } = await board();
  const nodes = data.board!.nodes;
  expect(nodes.map((node) => [node.type, node.title, node.position])).toEqual([
    ["image", "hero", { x: 100, y: 50 }],
    ["document", "notes", { x: 500, y: 50 }],
    ["audio", "jump", { x: 900, y: 50 }],
    ["model-3d", "robot", { x: 100, y: 530 }],
  ]);
  const path_ = (index: number) => data.assets[nodes[index]!.data.assetId as string]?.path;
  // Copied beside what is there, the project's own file used where it is, the upload moved in.
  expect([path_(0), path_(2), path_(3)]).toEqual([".ohmygame/media/imported/hero-2.png", "jump.wav", ".ohmygame/media/imported/robot.glb"]);
  expect(readFileSync(path.join(project, ".ohmygame/media/imported/hero-2.png"), "utf8")).toBe("png");
  expect(existsSync(upload)).toBe(false);
  expect(Object.values(data.documents!)).toEqual([{ title: "notes", markdown: "# Plan\nA knight" }]);

  // Dropped onto the others, it goes to the nearest open space.
  const again = await client.run("canvas_import", { files: [path.join(outside, "hero.png")], x: 120, y: 60 });
  const moved = (await board()).data.board!.nodes.find((node) => node.id === (again.data as { added: string[] }).added[0])!;
  expect(moved.position).not.toEqual({ x: 120, y: 60 });
  await client.run("canvas_edit", { edits: [{ op: "remove", id: moved.id }] });

  writeFileSync(path.join(outside, "level.csv"), "a,b");
  expect(await client.run("canvas_import", { files: [path.join(outside, "hero.png"), path.join(outside, "level.csv")] }).catch((cause: EngineCallError) => cause.body)).toMatchObject({
    code: "invalid_input",
    message: "level.csv isn't a picture, video, sound, 3D model, Markdown or text file.",
  });
  expect(readdirSync(path.join(project, ".ohmygame/media/imported")).sort()).toEqual(["hero-2.png", "hero-3.png", "hero.png", "robot.glb"]);
  expect((await board()).data.board!.nodes).toHaveLength(4);
});

test("canvas read says what is on the canvas, for an agent to work on it", async () => {
  expect((await client.run("canvas_read", {})).text).toContain("This project has no canvas yet.");
  seed();
  const text = (await client.run("canvas_read", {})).text;
  expect(text).toContain(`Board ${BOARD} "Untitled": 3 nodes`);
  expect(text).toContain('- ship image "Player ship": codex-cli/codex-image: Player ship → .ohmygame/media/generated/ship.png');
  expect(text).toContain('- enemy image "Enemy ship": codex-cli/codex-image: Enemy ship [last run failed: The model refused]');
  expect(text).toContain("- note text: Enemies come down");
  const full = (await client.run("canvas_read", { nodes: ["enemy"] })).text;
  expect(full).toContain('"prompt":"Enemy ship"');
  await expect(client.run("canvas_read", { board: "nope" })).rejects.toMatchObject({ body: { code: "not_found" } });
});
