// The canvas (M6 task 8, M8 task 5): `canvas_board` reads OhMyGame's canvas files as the app writes them,
// `canvas.changed` follows them, whoever writes, and `canvas edit` and `canvas read` work on them as the app does.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";

import { canvasModule, projectModule, startEngine, type RunningEngine } from "../packages/engine/src/index.ts";
import { EngineCallError, EngineClient } from "../packages/client/src/index.ts";
import type { CanvasBoardData, CanvasChangedEvent, EngineEvent } from "../packages/protocol/src/index.ts";
import { zipFiles } from "../apps/web/src/zip.ts";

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
  write(".ohmygame/canvas/index.json", { version: 1, boards: [{ id: BOARD, name: "Untitled" }, { id: "second", name: "Levels" }], documents: [] });
  write(`.ohmygame/canvas/boards/${BOARD}.json`, {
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
  engine = await startEngine({ home: path.join(temp, "home"), modules: [projectModule(), canvasModule()] });
  client = new EngineClient({ url: engine.url, token: engine.token, cwd: project });
});

afterEach(async () => {
  await engine.close();
  rmSync(temp, { recursive: true, force: true, maxRetries: 20 });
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
  // Only the files this board's nodes made; one not in the project any more says so, and its record stays.
  expect(data.assets).toEqual({ "asset-ship": { path: ".ohmygame/media/generated/ship.png", name: "ship.png", missing: true } });
  mkdirSync(path.join(project, ".ohmygame/media/generated"), { recursive: true });
  writeFileSync(path.join(project, ".ohmygame/media/generated/ship.png"), "png");
  expect((await board()).data.assets).toEqual({ "asset-ship": { path: ".ohmygame/media/generated/ship.png", name: "ship.png" } });
  // An asset path outside the project is treated as missing rather than probing outside `root`.
  const outside = path.join(temp, "outside.png");
  writeFileSync(outside, "png");
  writeFileSync(path.join(project, ".ohmygame/assets.json"), JSON.stringify({ version: 2, assets: { "asset-ship": { name: "outside.png", path: "../outside.png" } } }));
  expect((await board()).data.assets).toEqual({ "asset-ship": { path: "../outside.png", name: "outside.png", missing: true } });
  writeFileSync(path.join(project, ".ohmygame/assets.json"), JSON.stringify({ version: 2, assets: { "asset-ship": { name: "ship.png", path: ".ohmygame/media/generated/ship.png" } } }));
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

  // A line the old app drew, which reads nothing, goes when it is disconnected; disconnecting it again says so.
  await client.run("canvas_edit", { board: BOARD, edits: [{ op: "disconnect", from: "note", to: "enemy" }] });
  expect((await board()).data.board?.edges).toEqual([]);
  await expect(client.run("canvas_edit", { board: BOARD, edits: [{ op: "disconnect", from: "note", to: "enemy" }] })).rejects.toMatchObject({ body: { message: expect.stringContaining("Node enemy doesn't read node note") } });
});

test("a board's document nodes read project Markdown files directly, follow renames, and respect project_design", async () => {
  write(".ohmygame/canvas/index.json", { version: 1, boards: [{ id: BOARD, name: "Untitled" }] });
  write("docs/design.md", "# Meteor Run\n\nDodge the rocks.");
  const doc = (id: string, filePath: string) => ({ id, type: "document", position: { x: 0, y: 0 }, data: { path: filePath } });
  write(`.ohmygame/canvas/boards/${BOARD}.json`, { version: 2, viewport: { width: 1280, height: 720 }, nodes: [doc("d1", "docs/design.md"), doc("d2", "docs/gone.md"), doc("d3", "../escape.md")], edges: [] });
  expect((await board()).data.documents).toEqual({
    "docs/design.md": { markdown: "# Meteor Run\n\nDodge the rocks." },
    "docs/gone.md": { missing: true },
    "../escape.md": { missing: true },
  });

  // Adding a document node references a project file path; writing the file updates what the board reads.
  write("docs/plan.md", "# Plan");
  const made = await edit([{ op: "add", type: "document", id: "d4", path: "docs/plan.md" }]);
  expect(made.text).toContain("Added d4 (document)");
  expect(file(`.ohmygame/canvas/boards/${BOARD}.json`).nodes.find((node: { id: string }) => node.id === "d4").data.path).toBe("docs/plan.md");
  await client.run("file_write", { path: "docs/design.md", content: "# Meteor Run\n\nDodge the rocks. Grab the stars.", base: "# Meteor Run\n\nDodge the rocks." });
  expect(readFileSync(path.join(project, "docs/design.md"), "utf8")).toBe("# Meteor Run\n\nDodge the rocks. Grab the stars.");
  await expect(client.run("file_write", { path: "docs/design.md", content: "stale", base: "wrong" })).rejects.toMatchObject({ body: { code: "conflict" } });
  await expect(edit([{ op: "add", type: "document" }])).rejects.toMatchObject({ body: { message: expect.stringContaining("project file path") } });
  await expect(edit([{ op: "add", type: "document", path: ".ohmygame/secret.md" }])).rejects.toMatchObject({ body: { message: expect.stringContaining(".ohmygame") } });
  await expect(edit([{ op: "add", type: "document", path: ".OHMYGAME/secret.md" }])).rejects.toMatchObject({ body: { message: expect.stringContaining(".OHMYGAME") } });
  await expect(edit([{ op: "add", type: "document", path: ".Git/config" }])).rejects.toMatchObject({ body: { message: expect.stringContaining(".Git") } });
  await expect(edit([{ op: "add", type: "document", path: "OHMYGAME.JSON" }])).rejects.toMatchObject({ body: { message: expect.stringContaining("OHMYGAME.JSON") } });
  await expect(edit([{ op: "add", type: "document", path: "C:/docs/design.md" }])).rejects.toMatchObject({ body: { message: expect.stringContaining("project file path") } });
  await expect(edit([{ op: "add", type: "document", path: "c:\\docs\\design.md" }])).rejects.toMatchObject({ body: { message: expect.stringContaining("project file path") } });
  await expect(edit([{ op: "add", type: "document", path: "docs/plan.md", markdown: "x" }])).rejects.toMatchObject({ body: { message: expect.stringContaining("omg file write") } });
  // Updating a document node's data.path enforces the exact same guards and normalization as add.
  await expect(edit([{ op: "update", id: "d4", data: { path: ".OHMYGAME/secret.md" } }])).rejects.toMatchObject({ body: { message: expect.stringContaining(".OHMYGAME") } });
  await expect(edit([{ op: "update", id: "d4", data: { path: ".Git/HEAD" } }])).rejects.toMatchObject({ body: { message: expect.stringContaining(".Git") } });
  await expect(edit([{ op: "update", id: "d4", data: { path: "OHMYGAME.JSON" } }])).rejects.toMatchObject({ body: { message: expect.stringContaining("OHMYGAME.JSON") } });
  await expect(edit([{ op: "update", id: "d4", data: { path: "C:/docs/plan.md" } }])).rejects.toMatchObject({ body: { message: expect.stringContaining("project file path") } });
  await expect(edit([{ op: "update", id: "d4", data: { path: "../escape.md" } }])).rejects.toMatchObject({ body: { message: expect.stringContaining("project file path") } });
  await expect(edit([{ op: "update", id: "d4", data: { path: null } }])).rejects.toMatchObject({ body: { message: expect.stringContaining("project file path") } });
  await edit([{ op: "update", id: "d4", data: { path: "docs\\plan.md" } }]);
  expect(file(`.ohmygame/canvas/boards/${BOARD}.json`).nodes.find((node: { id: string }) => node.id === "d4").data.path).toBe("docs/plan.md");

  // A very long document comes cut short, and says so.
  write("docs/design.md", "x".repeat(250_000));
  const long = (await board()).data.documents["docs/design.md"]!;
  expect(long.truncated).toBe(true);
  expect(long.markdown!.length).toBeLessThan(250_000);

  // Main design document lives in ohmygame.json (`project_design`), and file_rename keeps both ohmygame.json and canvas nodes in sync.
  expect((await board()).data.mainDocument).toBeUndefined();
  await client.run("project_design", { path: "docs/plan.md" });
  expect(file("ohmygame.json").design).toBe("docs/plan.md");
  expect((await board()).data.mainDocument).toBe("docs/plan.md");
  await client.run("file_rename", { path: "docs/plan.md", name: "game-design.md" });
  expect(file("ohmygame.json").design).toBe("docs/game-design.md");
  expect(file(`.ohmygame/canvas/boards/${BOARD}.json`).nodes.find((node: { id: string }) => node.id === "d4").data.path).toBe("docs/game-design.md");
  expect((await board()).data.mainDocument).toBe("docs/game-design.md");
  await client.run("project_design", { clear: true });
  expect(file("ohmygame.json").design).toBeUndefined();
  expect((await board()).data.mainDocument).toBeUndefined();
  await expect(client.run("project_design", { path: "docs/nope.md" })).rejects.toMatchObject({ body: { code: "not_found" } });
});

test("tables: made from columns and rows, changed whole or in part, imported from CSV, read by agents", async () => {
  write(".ohmygame/canvas/index.json", { version: 1, boards: [{ id: BOARD, name: "Untitled" }], documents: [] });
  const made = await edit([
    { op: "add", type: "table", id: "t1", title: "Enemies", columns: ["Name", { title: "HP", type: "number" }, { title: "Flies", type: "boolean" }], rows: [["Slime", "3", "no"], ["Bat", 2, true]] },
    { op: "add", type: "table", id: "t2" },
  ]);
  expect(made.text).toContain('Added t1 (table "Enemies")');
  const nodes = file(`.ohmygame/canvas/boards/${BOARD}.json`).nodes;
  const tableId = nodes[0].data.tableId as string;
  const table = file(`.ohmygame/canvas/tables/${tableId}.json`);
  expect(table).toMatchObject({ version: 1, id: tableId, title: "Enemies" });
  expect(table.columns.map((column: { title: string; type: string }) => `${column.title}:${column.type}`)).toEqual(["Name:text", "HP:number", "Flies:boolean"]);
  const [name, hp, flies] = table.columns.map((column: { id: string }) => column.id);
  expect(table.rows.map((row: { cells: Record<string, unknown> }) => row.cells)).toEqual([{ [name]: "Slime", [hp]: 3, [flies]: false }, { [name]: "Bat", [hp]: 2, [flies]: true }]);
  // A table node without columns is the app's new table: three text columns, three empty rows.
  const empty = file(`.ohmygame/canvas/tables/${nodes[1].data.tableId}.json`);
  expect([empty.title, empty.columns.map((column: { title: string }) => column.title), empty.rows.length]).toEqual(["Untitled table", ["Name", "Value", "Notes"], 3]);
  expect(file(".ohmygame/canvas/index.json").tables).toEqual([{ id: tableId, title: "Enemies" }, { id: nodes[1].data.tableId, title: "Untitled table" }]);

  // Changed: a column added (the others kept by id, with their cells), then the rows by column id, then the title.
  await edit([{ op: "table", id: "t1", columns: [{ id: name, title: "Name" }, { id: hp, title: "HP" }, "Speed"] }]);
  let now = file(`.ohmygame/canvas/tables/${tableId}.json`);
  expect(now.columns.map((column: { title: string }) => column.title)).toEqual(["Name", "HP", "Speed"]);
  expect(now.rows[0].cells).toEqual({ [name]: "Slime", [hp]: 3 });
  const speed = now.columns[2].id;
  const renamed = await edit([{ op: "table", id: "t1", title: "Monsters", rows: [{ id: now.rows[0].id, cells: { [name]: "Slime", [hp]: 4, [speed]: "slow" } }] }]);
  // Undone, the table and its node's title are as they were; redone, as the edit made them.
  const kept = now;
  const back = await edit((renamed.data as { undo: unknown[] }).undo);
  expect([file(`.ohmygame/canvas/tables/${tableId}.json`), file(`.ohmygame/canvas/boards/${BOARD}.json`).nodes[0].title]).toEqual([kept, "Enemies"]);
  await edit((back.data as { undo: unknown[] }).undo);
  now = file(`.ohmygame/canvas/tables/${tableId}.json`);
  expect(now.rows).toEqual([{ id: table.rows[0].id, cells: { [name]: "Slime", [hp]: 4, [speed]: "slow" } }]);
  expect(file(".ohmygame/canvas/index.json").tables[0].title).toBe("Monsters");
  const data = (await board()).data;
  expect(data.board!.nodes.find((node) => node.id === "t1")?.title).toBe("Monsters");
  expect(data.tables[tableId]).toEqual(now);

  // Wrong cells and edits change nothing.
  await expect(edit([{ op: "table", id: "t1", rows: [["Bat", "lots"]] }])).rejects.toMatchObject({ body: { message: expect.stringContaining('Row 1, column 2 is in the number column "HP"; give a number') } });
  await expect(edit([{ op: "table", id: "t1", rows: [["a", 1, "x", "extra"]] }])).rejects.toMatchObject({ body: { message: expect.stringContaining("Row 1 has 4 cells for 3 columns") } });
  await expect(edit([{ op: "table", id: "t1", columns: [] }])).rejects.toMatchObject({ body: { message: expect.stringContaining("1 to 100 columns") } });
  await expect(edit([{ op: "update", id: "t1", rows: [] }])).rejects.toMatchObject({ body: { message: expect.stringContaining("update doesn't change rows") } });
  expect(file(`.ohmygame/canvas/tables/${tableId}.json`)).toEqual(now);

  // Agents read it: its size in the list, its cells when asked about it.
  const listed = await client.run("canvas_read", {});
  expect(listed.text).toContain(`- t1 table "Monsters": table ${tableId} "Monsters" (3 columns × 1 row)`);
  expect(listed.text).toContain(`Tables: ${tableId} "Monsters" (.ohmygame/canvas/tables/${tableId}.json)`);
  const one = await client.run("canvas_read", { nodes: ["t1"] });
  expect(one.text).toContain("  3 columns × 1 row:\n  Name\tHP (number)\tSpeed\n  Slime\t4\tslow");

  // A CSV comes in as a table: its first row the titles, quoted commas and newlines kept.
  writeFileSync(path.join(project, "items.csv"), 'Item,Cost,Note\r\nSword,10,"sharp, shiny"\r\nShield,8,"two\nlines"\r\n');
  writeFileSync(path.join(project, "bad.tsv"), 'a\t"b');
  await expect(client.run("canvas_import", { files: ["bad.tsv"] })).rejects.toMatchObject({ body: { message: "bad.tsv: A quoted cell is missing its closing quote." } });
  const imported = await client.run("canvas_import", { files: ["items.csv"] });
  expect(imported.text).toMatch(/Added table-\w+ \(table "items\.csv"\)/);
  const csv = Object.values((await board()).data.tables).find((each) => each.title === "items")!;
  expect(csv.columns.map((column) => column.title)).toEqual(["Item", "Cost", "Note"]);
  expect(csv.rows.map((row) => csv.columns.map((column) => row.cells[column.id]))).toEqual([["Sword", "10", "sharp, shiny"], ["Shield", "8", "two\nlines"]]);

  // A broken table file is said, not shown.
  write(`.ohmygame/canvas/tables/${tableId}.json`, { version: 1, id: tableId });
  const broken = (await board()).data;
  expect(broken.tables[tableId]).toBeUndefined();
  expect(broken.issues).toContain(`.ohmygame/canvas/tables/${tableId}.json isn't a table this version knows.`);
});

test("no canvas yet, an unknown board, files from a newer OhMyGame and files it can't read", async () => {
  const empty = await board();
  expect(empty.data).toEqual({ boards: [], assets: {}, runs: {}, versions: {}, documents: {}, tables: {}, files: {}, issues: [] });
  expect(empty.text).toContain("This project has no canvas yet.");

  seed();
  const missing = await client.run("canvas_board", { board: "nope" }).catch((cause: EngineCallError) => cause.body);
  expect(missing).toMatchObject({ code: "not_found", message: `The canvas has no board nope; its boards: ${BOARD}, second.` });

  // A newer board and a broken registry: what can be read still is, and the problems are said.
  write(`.ohmygame/canvas/boards/${BOARD}.json`, { version: 3, viewport: { width: 1280, height: 720 }, nodes: [image("ship", "Player ship", "asset-ship"), "junk"], edges: [] });
  write(".ohmygame/assets.json", "{ not json");
  const odd = await board();
  expect(odd.data.board?.nodes.map((node) => node.id)).toEqual(["ship"]);
  expect(odd.data.assets).toEqual({});
  expect(odd.data.issues).toEqual([
    `.ohmygame/canvas/boards/${BOARD}.json is version 3, from a newer OhMyGame; some of it may be missing here.`,
    ".ohmygame/assets.json can't be read (not valid JSON); fix or remove it first.",
  ]);

  write(".ohmygame/canvas/index.json", "[]");
  expect((await board()).data).toMatchObject({ boards: [], issues: [".ohmygame/canvas/index.json can't be read (not a canvas index)."] });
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
  for (const title of ["a", "b", "c"]) write(`.ohmygame/canvas/boards/${BOARD}.json`, { version: 2, viewport: { width: 1280, height: 720 }, nodes: [image("ship", title)], edges: [] });
  await until(1);
  expect(events[0]).toEqual({ project, board: BOARD });

  // A generation finishing: any board may show it.
  job("j4", "enemy", "succeeded", "2026-12-04T14:47:00.000Z");
  await until(2);
  expect(events[1]).toEqual({ project });

  // Files that aren't the canvas's say nothing, nor OhMyGame's temporary files before they're renamed.
  write("index.html", "<p>hi</p>");
  write(`.ohmygame/canvas/boards/${BOARD}.json.0b1c.tmp`, "{}");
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
  const index = file(".ohmygame/canvas/index.json");
  expect(index).toMatchObject({ version: 1, boards: [{ name: "Untitled" }] });
  const id = index.boards[0].id;
  expect(made.text).toBe(`Board ${id}: 5 edits applied.\nAdded note (text)\nAdded hero (image "Hero")\nAdded ref (asset)`);
  const board = file(`.ohmygame/canvas/boards/${id}.json`);
  expect(board).toMatchObject({ id, version: 2, viewport: { width: 1280, height: 720 }, edges: [] });
  const hero = board.nodes.find((node: { id: string }) => node.id === "hero");
  // The app's defaults, what the edit gave, and what it reads.
  expect(hero.data).toEqual({ prompt: "pixel art", model: { provider: "pics", id: "paint" }, params: { resolution: "1K", aspectRatio: "1:1" }, images: [{ type: "node", nodeId: "ref" }], promptSource: { type: "node", nodeId: "note" } });
  // Auto-placed nodes flow left-to-right by dependency: roots (`note`, `ref`) stack in column 0 without overlap, and `hero` lands in column 1 to their right.
  const byId = new Map((board.nodes as { id: string; position: { x: number; y: number } }[]).map((node) => [node.id, node.position]));
  expect(byId.get("note")).toEqual({ x: 96, y: 96 });
  expect(byId.get("ref")!.x).toBe(96);
  expect(byId.get("ref")!.y).toBeGreaterThan(byId.get("note")!.y + 190);
  expect(byId.get("hero")!.x).toBeGreaterThan(byId.get("note")!.x + 300);
  const asset = board.nodes.find((node: { id: string }) => node.id === "ref").data;
  expect(asset.mediaType).toBe("image");
  expect(file(".ohmygame/assets.json").assets[asset.assetId]).toEqual({ name: "hero.png", path: "hero.png", origin: "workspace" });

  // One bad edit and none apply.
  const before = readFileSync(path.join(project, `.ohmygame/canvas/boards/${id}.json`), "utf8");
  await expect(edit([{ op: "update", id: "hero", title: "Knight" }, { op: "update", id: "nope", title: "x" }])).rejects.toMatchObject({ body: { code: "invalid_input", message: "No edit was applied: The board has no node nope. Fix that edit and send the whole list again." } });
  await expect(edit([{ op: "add", type: "image", width: 300 }])).rejects.toMatchObject({ body: { message: expect.stringContaining("image nodes size to their content") } });
  // Sized as the app sizes them: 100 to 4096, and back to the default size when the size is taken off.
  await edit([{ op: "add", type: "text", id: "sized", data: { text: "x" } }, { op: "update", id: "sized", width: 420, height: 260, position: { x: 10, y: 20 } }]);
  expect(file(`.ohmygame/canvas/boards/${id}.json`).nodes.find((node: { id: string }) => node.id === "sized")).toMatchObject({ width: 420, height: 260, position: { x: 10, y: 20 } });
  await expect(edit([{ op: "update", id: "sized", width: 50 }])).rejects.toMatchObject({ body: { message: expect.stringContaining("Node sized: its width is 100 to 4096") } });
  await expect(edit([{ op: "update", id: "sized", height: 5000 }])).rejects.toMatchObject({ body: { message: expect.stringContaining("its height is 100 to 4096") } });
  await edit([{ op: "update", id: "sized", width: null, height: null }]);
  expect(file(`.ohmygame/canvas/boards/${id}.json`).nodes.find((node: { id: string }) => node.id === "sized").width).toBeUndefined();
  await edit([{ op: "remove", id: "sized" }]);
  await expect(edit([{ op: "connect", from: "note", to: "ref" }])).rejects.toMatchObject({ body: { message: expect.stringContaining("asset node can't read a text node") } });
  expect(readFileSync(path.join(project, `.ohmygame/canvas/boards/${id}.json`), "utf8")).toBe(before);

  // Grouping, then removing the note: the image stops reading it and the group keeps what it held.
  const ungrouped = file(`.ohmygame/canvas/boards/${id}.json`);
  const grouped = await edit([{ op: "group", ids: ["hero", "ref"], name: "Characters", id: "chars" }, { op: "remove", id: "note" }]);
  const after = file(`.ohmygame/canvas/boards/${id}.json`);
  expect(after.nodes.map((node: { id: string; parentId?: string }) => `${node.id}${node.parentId ? `<${node.parentId}` : ""}`)).toEqual(["chars", "hero<chars", "ref<chars"]);
  expect(after.nodes[1].data.promptSource).toBeUndefined();
  expect(after.nodes[0]).toMatchObject({ type: "group", data: { name: "Characters" }, width: expect.any(Number), height: expect.any(Number) });
  // The edit it gives back undoes it exactly, and the undo's gives back the redo.
  const undo = (result: { data?: unknown }) => edit((result.data as { undo: unknown[] }).undo);
  const undone = await undo(grouped);
  expect(file(`.ohmygame/canvas/boards/${id}.json`)).toEqual(ungrouped);
  await undo(undone);
  expect(file(`.ohmygame/canvas/boards/${id}.json`)).toEqual(after);
  // A node put back as it was, even when another of a different type took its id.
  await undo(await edit([{ op: "remove", id: "ref" }, { op: "add", type: "text", id: "ref", width: 300, data: { text: "x" } }]));
  expect(file(`.ohmygame/canvas/boards/${id}.json`)).toEqual(after);
  // Reparenting a node into a group added after it keeps the parent before its child and converts coordinates cleanly.
  await edit([
    { op: "add", type: "text", id: "solo", position: { x: 250, y: 180 }, data: { text: "hi" } },
    { op: "add", type: "group", id: "later-group", position: { x: 200, y: 100 }, width: 400, height: 300 },
  ]);
  const reparented = await edit([{ op: "update", id: "solo", parentId: "later-group" }]);
  const withParent = file(`.ohmygame/canvas/boards/${id}.json`).nodes as { id: string; parentId?: string; position: { x: number; y: number } }[];
  expect(withParent.findIndex((n) => n.id === "later-group")).toBeLessThan(withParent.findIndex((n) => n.id === "solo"));
  expect(withParent.find((n) => n.id === "solo")).toMatchObject({ parentId: "later-group", position: { x: 50, y: 80 } });
  // Reparenting out of the group restores top-level coordinates.
  await edit([{ op: "update", id: "solo", parentId: null }]);
  expect(file(`.ohmygame/canvas/boards/${id}.json`).nodes.find((n: { id: string }) => n.id === "solo")).toMatchObject({ position: { x: 250, y: 180 } });
  expect(file(`.ohmygame/canvas/boards/${id}.json`).nodes.find((n: { id: string }) => n.id === "solo").parentId).toBeUndefined();
  await undo(reparented);
  await edit([{ op: "remove", id: "solo" }, { op: "remove", id: "later-group" }]);
  // Nothing but the canvas's own files was written, and no temporary file was left.
  expect(readdirSync(path.join(project, ".ohmygame/canvas/boards"))).toEqual([`${id}.json`]);
  expect(existsSync(path.join(project, ".ohmygame/canvas/documents"))).toBe(false);
});

test("canvas edit connects audio and video nodes and assets to a video node as references", async () => {
  writeFileSync(path.join(project, "bgm.mp3"), "mp3");
  writeFileSync(path.join(project, "clip.mp4"), "mp4");
  writeFileSync(path.join(project, "frame.png"), "png");
  await edit([
    { op: "add", type: "video", id: "out", data: { prompt: "animate with sound" } },
    { op: "add", type: "audio", id: "a1", data: { prompt: "epic drums" } },
    { op: "add", type: "video", id: "v0", data: { prompt: "reference motion" } },
    { op: "add", type: "asset", id: "aAsset", path: "bgm.mp3" },
    { op: "add", type: "asset", id: "vAsset", path: "clip.mp4" },
    { op: "add", type: "asset", id: "iAsset", path: "frame.png" },
    { op: "add", type: "image", id: "pic", data: { prompt: "still" } },
    { op: "connect", from: "a1", to: "out" },
    { op: "connect", from: "v0", to: "out" },
    { op: "connect", from: "aAsset", to: "out" },
    { op: "connect", from: "vAsset", to: "out" },
    { op: "connect", from: "iAsset", to: "out" },
  ]);
  const index = file(".ohmygame/canvas/index.json");
  const id = index.boards[0].id;
  const readOut = () => file(`.ohmygame/canvas/boards/${id}.json`).nodes.find((node: { id: string }) => node.id === "out");
  expect(readOut().data.references).toEqual([
    { type: "node", nodeId: "a1" },
    { type: "node", nodeId: "v0" },
    { type: "node", nodeId: "aAsset" },
    { type: "node", nodeId: "vAsset" },
    { type: "node", nodeId: "iAsset" },
  ]);
  await edit([
    { op: "disconnect", from: "a1", to: "out" },
    { op: "disconnect", from: "v0", to: "out" },
  ]);
  expect(readOut().data.references).toEqual([
    { type: "node", nodeId: "aAsset" },
    { type: "node", nodeId: "vAsset" },
    { type: "node", nodeId: "iAsset" },
  ]);
  // Audio still cannot connect to an image node.
  await expect(edit([{ op: "connect", from: "a1", to: "pic" }])).rejects.toMatchObject({ body: { message: expect.stringContaining("image node can't read a audio node") } });
  // Library references on a video node accept video and audio paths; image nodes still accept pictures only.
  await edit([{ op: "update", id: "out", data: { references: [{ type: "library", path: "clip.mp4" }, { type: "library", path: "bgm.mp3" }] } }]);
  expect(readOut().data.references).toEqual([
    { type: "library", assetId: expect.any(String) },
    { type: "library", assetId: expect.any(String) },
  ]);
  await expect(edit([{ op: "update", id: "pic", data: { images: [{ type: "library", path: "bgm.mp3" }] } }])).rejects.toMatchObject({
    body: { message: expect.stringContaining("bgm.mp3 isn't a picture") },
  });
});

test("canvas boards adds, renames, moves and removes boards as the app does", async () => {
  seed();
  const boards = async (input: Record<string, unknown>) => client.run("canvas_boards", input);
  const added = await boards({ add: "  Bosses " });
  const id = (added.data as { board: string }).board;
  expect(added.text).toBe(`Added board ${id} "Bosses".`);
  expect(file(`.ohmygame/canvas/boards/${id}.json`)).toEqual({ id, version: 2, viewport: { width: 1280, height: 720 }, nodes: [], edges: [] });
  expect((await boards({ board: id, move: "up" })).text).toBe(`Moved board ${id} "Bosses" to 2 of 3.`);
  expect((await boards({ board: id, rename: " " })).text).toBe(`Renamed board ${id} "Untitled".`);
  expect(file(".ohmygame/canvas/index.json").boards.map((option: { name: string }) => option.name)).toEqual(["Untitled", "Untitled", "Levels"]);
  // Removing one leaves the rest of the canvas: its jobs, documents and files.
  expect((await boards({ board: "second", remove: true })).text).toBe('Removed board second "Levels".');
  expect(existsSync(path.join(project, ".ohmygame/canvas/boards/second.json"))).toBe(false);
  expect(existsSync(path.join(project, ".ohmygame/jobs/other-board.json"))).toBe(true);
  await boards({ board: id, remove: true });
  await expect(boards({ board: BOARD, remove: true })).rejects.toMatchObject({ body: { code: "invalid_input", message: "The canvas keeps at least one board." } });
  await expect(boards({ board: BOARD, rename: "x", remove: true })).rejects.toMatchObject({ body: { message: "Give one of --add, --rename, --move or --remove." } });
  await expect(boards({ rename: "x" })).rejects.toMatchObject({ body: { message: "Say which board with --board." } });
  await expect(boards({ board: "nope", move: "down" })).rejects.toMatchObject({ body: { code: "not_found" } });
  // Up to a hundred, as the app allows.
  write(".ohmygame/canvas/index.json", { version: 1, boards: Array.from({ length: 100 }, (_, n) => ({ id: `b${n}`, name: `B${n}` })), documents: [] });
  await expect(boards({ add: "One more" })).rejects.toMatchObject({ body: { message: "The canvas holds up to 100 boards." } });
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
    ["document", undefined, { x: 500, y: 50 }],
    ["audio", "jump", { x: 900, y: 50 }],
    ["model-3d", "robot", { x: 100, y: 530 }],
  ]);
  const path_ = (index: number) => data.assets[nodes[index]!.data.assetId as string]?.path;
  // Copied beside what is there, external Markdown copied into docs/, the project's own file used where it is, the upload moved in.
  expect([path_(0), nodes[1]!.data.path, path_(2), path_(3)]).toEqual([".ohmygame/media/imported/hero-2.png", "docs/notes.md", "jump.wav", ".ohmygame/media/imported/robot.glb"]);
  expect(readFileSync(path.join(project, ".ohmygame/media/imported/hero-2.png"), "utf8")).toBe("png");
  expect(readFileSync(path.join(project, "docs/notes.md"), "utf8")).toBe("# Plan\nA knight");
  expect(existsSync(upload)).toBe(false);
  expect(data.documents).toEqual({ "docs/notes.md": { markdown: "# Plan\nA knight" } });

  // Dropped onto the others, it goes to the nearest open space.
  const again = await client.run("canvas_import", { files: [path.join(outside, "hero.png")], x: 120, y: 60 });
  const moved = (await board()).data.board!.nodes.find((node) => node.id === (again.data as { added: string[] }).added[0])!;
  expect(moved.position).not.toEqual({ x: 120, y: 60 });
  await client.run("canvas_edit", { edits: [{ op: "remove", id: moved.id }] });

  // Importing a document from inside .ohmygame (even with uppercase casing) copies it into docs/ rather than referencing internal storage.
  write(".OHMYGAME/draft.md", "# Internal draft");
  const internalDoc = await client.run("canvas_import", { files: [".OHMYGAME/draft.md"] });
  const internalId = (internalDoc.data as { added: string[] }).added[0]!;
  expect((await board()).data.board!.nodes.find((node) => node.id === internalId)?.data.path).toBe("docs/draft.md");
  await client.run("canvas_edit", { edits: [{ op: "remove", id: internalId }] });

  // A page's folder that isn't a ZIP after all: nothing comes in, and what was copied before it goes again.
  const broken = path.join(temp, "home/uploads/9a9a.zip");
  writeFileSync(broken, "not a zip");
  expect(await client.run("canvas_import", { files: [path.join(outside, "hero.png"), broken], names: ["", "Levels/"] }).catch((cause: EngineCallError) => cause.body)).toMatchObject({
    code: "invalid_input",
    message: expect.stringContaining("Levels: The archive can't be unpacked"),
  });
  expect(readdirSync(path.join(project, ".ohmygame/media/imported")).sort()).toEqual(["hero-2.png", "hero-3.png", "hero.png", "robot.glb"]);
  expect(readdirSync(path.join(project, ".ohmygame/media/files"))).toEqual([]);
  expect((await board()).data.board!.nodes).toHaveLength(4);
});

test("canvas import puts other files and folders on a board as file nodes, as the app keeps them", async () => {
  const outside = path.join(temp, "dropped");
  mkdirSync(path.join(outside, "Tiles/node_modules"), { recursive: true });
  writeFileSync(path.join(outside, "level.pdf"), "%PDF-1.7");
  writeFileSync(path.join(outside, "Tiles/grass.tsx"), "<tileset/>");
  writeFileSync(path.join(outside, "Tiles/node_modules/skip.js"), "x");
  mkdirSync(path.join(project, "maps"));
  writeFileSync(path.join(project, "maps/one.tmx"), "<map/>");
  // A folder a page packed as a ZIP, named with a trailing /.
  mkdirSync(path.join(temp, "home/uploads"), { recursive: true });
  const packed = path.join(temp, "home/uploads/77ab.zip");
  const zipped = await zipFiles(Object.entries({ "sfx/boom.txt": "boom", "readme.txt": "hi" }).map(([name, text]) => ({ path: name, file: new File([text], name) })));
  writeFileSync(packed, Buffer.from(await zipped.arrayBuffer()));

  const imported = await client.run("canvas_import", { files: [path.join(outside, "level.pdf"), path.join(outside, "Tiles"), "maps/one.tmx", packed], names: ["", "", "", "Sounds/"] });
  expect(imported.text).toMatch(/added 4 nodes\.\nAdded file-\w+ \(file "level\.pdf"\)\nAdded file-\w+ \(folder "Tiles"\)\nAdded file-\w+ \(file "one\.tmx"\)\nAdded file-\w+ \(folder "Sounds"\)$/);
  const { data } = await board();
  expect(data.board!.nodes.map((node) => node.data)).toEqual([
    { path: ".ohmygame/media/files/level.pdf" },
    { path: ".ohmygame/media/files/Tiles", directory: true },
    { path: "maps/one.tmx" },
    { path: ".ohmygame/media/files/Sounds", directory: true },
  ]);
  expect(readFileSync(path.join(project, ".ohmygame/media/files/Tiles/grass.tsx"), "utf8")).toBe("<tileset/>");
  expect(existsSync(path.join(project, ".ohmygame/media/files/Tiles/node_modules"))).toBe(false);
  expect(readFileSync(path.join(project, ".ohmygame/media/files/Sounds/sfx/boom.txt"), "utf8")).toBe("boom");
  expect(existsSync(packed)).toBe(false);
  // The page shows each one's size, or how much a folder holds.
  expect(data.files).toEqual({ ".ohmygame/media/files/level.pdf": { bytes: 8 }, ".ohmygame/media/files/Tiles": { items: 1 }, "maps/one.tmx": { bytes: 6 }, ".ohmygame/media/files/Sounds": { items: 2 } });
  // Again: beside the first, under a new name.
  await client.run("canvas_import", { files: [path.join(outside, "level.pdf"), path.join(outside, "Tiles")] });
  expect(readdirSync(path.join(project, ".ohmygame/media/files")).sort()).toEqual(["Sounds", "Tiles", "Tiles-2", "level-2.pdf", "level.pdf"]);
  rmSync(path.join(project, "maps/one.tmx"));
  expect((await board()).data.files["maps/one.tmx"]).toEqual({ missing: true });
  expect((await client.run("canvas_read", {})).text).toMatch(/- file-\w+ file "Tiles": folder \.ohmygame\/media\/files\/Tiles/);
});

test("canvas read says what is on the canvas, for an agent to work on it", async () => {
  expect((await client.run("canvas_read", {})).text).toContain("This project has no canvas yet.");
  seed();
  const text = (await client.run("canvas_read", {})).text;
  expect(text).toContain(`Board ${BOARD} "Untitled": 3 nodes`);
  // Its file isn't there: the agent is told, not shown a path as if it were, alongside each node's coordinates.
  expect(text).toContain('- ship image "Player ship": codex-cli/codex-image: Player ship → .ohmygame/media/generated/ship.png (file missing) @(96,96)\n');
  mkdirSync(path.join(project, ".ohmygame/media/generated"), { recursive: true });
  writeFileSync(path.join(project, ".ohmygame/media/generated/ship.png"), "png");
  expect((await client.run("canvas_read", {})).text).toContain('- ship image "Player ship": codex-cli/codex-image: Player ship → .ohmygame/media/generated/ship.png @(96,96)\n');
  expect(text).toContain('- enemy image "Enemy ship": codex-cli/codex-image: Enemy ship [last run failed: The model refused] @(96,96)');
  expect(text).toContain("- note text: Enemies come down @(0,400)");
  const full = (await client.run("canvas_read", { nodes: ["enemy"] })).text;
  expect(full).toContain('"prompt":"Enemy ship"');
  await expect(client.run("canvas_read", { board: "nope" })).rejects.toMatchObject({ body: { code: "not_found" } });
});

test("canvas edit resolves library reference paths on media nodes, preserves asset provenance, and supports undo", async () => {
  mkdirSync(path.join(project, "art"), { recursive: true });
  writeFileSync(path.join(project, "art/hero.png"), "png1");
  writeFileSync(path.join(project, "art/style.webp"), "webp2");
  writeFileSync(path.join(project, "art/clip.mp4"), "mp4");
  write(".ohmygame/assets.json", {
    version: 2,
    assets: { "gen-hero": { name: "hero.png", path: "art/hero.png", origin: "generated", prompt: "pixel hero" } },
  });

  await client.run("canvas_edit", {
    edits: [
      { op: "add", id: "shot", type: "image", data: { prompt: "hero", images: [{ type: "library", path: "art/hero.png" }] } },
      { op: "add", id: "vid", type: "video", data: { prompt: "cutscene", references: [{ type: "library", path: "art/hero.png" }] } },
    ],
  });
  const updated = (await client.run("canvas_edit", {
    edits: [
      { op: "update", id: "shot", data: { images: [{ type: "library", path: "art/hero.png" }, { type: "library", path: "art/style.webp" }] } },
    ],
  })).data as { undo: unknown[] };

  const after = (await board()).data;
  const shot = after.board!.nodes.find((node) => node.id === "shot")!;
  const refs = shot.data.images as { type: string; assetId: string }[];
  expect(refs).toHaveLength(2);
  expect(refs[0]).toEqual({ type: "library", assetId: "gen-hero" });
  expect(refs.every((entry) => entry.type === "library" && typeof entry.assetId === "string")).toBe(true);
  expect(refs.map((entry) => after.assets[entry.assetId]?.path)).toEqual(["art/hero.png", "art/style.webp"]);
  const vid = after.board!.nodes.find((node) => node.id === "vid")!;
  const vidRefs = vid.data.references as { type: string; assetId: string }[];
  expect(vidRefs).toEqual([{ type: "library", assetId: "gen-hero" }]);
  // Resolving a previously generated asset preserves its original provenance and prompt.
  const registry = JSON.parse(readFileSync(path.join(project, ".ohmygame/assets.json"), "utf8")) as { assets: Record<string, { origin?: string; prompt?: string }> };
  expect(registry.assets["gen-hero"]).toMatchObject({ origin: "generated", prompt: "pixel hero" });

  // Unsupported media kinds (video on an image node, 3D model on a video node) and outside-project paths are refused without mutating the board.
  write("art/mesh.glb", "glb");
  await expect(client.run("canvas_edit", { edits: [{ op: "update", id: "shot", data: { images: [{ type: "library", path: "art/clip.mp4" }] } }] })).rejects.toMatchObject({
    body: { code: "invalid_input", message: expect.stringContaining("art/clip.mp4 isn't a picture") },
  });
  await expect(client.run("canvas_edit", { edits: [{ op: "update", id: "vid", data: { references: [{ type: "library", path: "art/mesh.glb" }] } }] })).rejects.toMatchObject({
    body: { code: "invalid_input", message: expect.stringContaining("art/mesh.glb isn't a picture, video or audio file") },
  });
  await expect(client.run("canvas_edit", { edits: [{ op: "update", id: "shot", data: { images: [{ type: "library", path: "../outside.png" }] } }] })).rejects.toMatchObject({
    body: { code: "invalid_input", message: expect.stringContaining("outside the project") },
  });

  // Undo restores the previous single-image reference list.
  await client.run("canvas_edit", { edits: updated.undo });
  const undone = (await board()).data;
  const undoneRefs = undone.board!.nodes.find((node) => node.id === "shot")!.data.images as { type: string; assetId: string }[];
  expect(undoneRefs.map((entry) => undone.assets[entry.assetId]?.path)).toEqual(["art/hero.png"]);
});

test("failed canvas import leaves no orphan entries in assets.json and cleans up copied files", async () => {
  const outside = path.join(temp, "external.png");
  writeFileSync(outside, "png-bytes");
  const badTsv = path.join(temp, "broken.tsv");
  writeFileSync(badTsv, 'a\t"unclosed');

  await expect(client.run("canvas_import", { files: [outside, badTsv] })).rejects.toMatchObject({ body: { code: "invalid_input" } });
  expect(existsSync(path.join(project, ".ohmygame/assets.json"))).toBe(false);
  expect(existsSync(path.join(project, ".ohmygame/media/imported/external.png"))).toBe(false);

  // Also when importing onto a nonexistent board after copying a media file.
  seed();
  const beforeAssets = readFileSync(path.join(project, ".ohmygame/assets.json"), "utf8");
  await expect(client.run("canvas_import", { files: [outside], board: "no-such-board" })).rejects.toMatchObject({ body: { code: "not_found" } });
  expect(readFileSync(path.join(project, ".ohmygame/assets.json"), "utf8")).toBe(beforeAssets);
  expect(existsSync(path.join(project, ".ohmygame/media/imported/external.png"))).toBe(false);
});

test("canvas edit auto-places multi-column DAGs and wraps standalone roots without overlap", async () => {
  await edit([
    { op: "add", id: "r1", type: "text", data: { text: "Doc" } },
    { op: "add", id: "r2", type: "text", data: { text: "Style" } },
    { op: "add", id: "r3", type: "image", title: "Hero", data: { prompt: "hero" } },
    { op: "add", id: "r4", type: "image", title: "Standalone", data: { prompt: "solo" } },
    { op: "add", id: "c1", type: "image", title: "Battle", data: { prompt: "battle" } },
    { op: "add", id: "c2", type: "image", title: "Map", data: { prompt: "map" } },
    { op: "add", id: "d1", type: "image", title: "Cards", data: { prompt: "cards" } },
    { op: "connect", from: "r2", to: "c1" },
    { op: "connect", from: "r3", to: "c1" },
    { op: "connect", from: "r1", to: "c2" },
    { op: "connect", from: "c1", to: "d1" },
    { op: "connect", from: "c2", to: "d1" },
  ]);
  const nodes = (await board()).data.board!.nodes;
  const pos = (id: string) => nodes.find((node) => node.id === id)!.position;
  // First 3 roots stack in column 0; 4th standalone root wraps into column 1.
  expect([pos("r1").x, pos("r2").x, pos("r3").x]).toEqual([96, 96, 96]);
  expect(pos("r1").y).toBeLessThan(pos("r2").y);
  expect(pos("r2").y).toBeLessThan(pos("r3").y);
  expect(pos("r4").x).toBeGreaterThan(96);
  // Downstream nodes move strictly right by dependency depth, stacking vertically in their column without overlap.
  expect(pos("c1").x).toBe(pos("c2").x);
  expect(pos("c1").x).toBeGreaterThan(pos("r3").x);
  expect(Math.abs(pos("c1").y - pos("c2").y)).toBeGreaterThanOrEqual(320);
  expect(pos("d1").x).toBeGreaterThan(pos("c1").x);
});
