// The canvas (M6 task 8, M8 task 5): `canvas_board` reads OhMyGame's canvas files as the app writes them,
// `canvas.changed` follows them, whoever writes, and `canvas edit` and `canvas read` work on them as the app does.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { crc32 } from "node:zlib";
import { afterEach, beforeEach, expect, test } from "vitest";

import { canvasModule, projectModule, startEngine, type RunningEngine } from "../packages/engine/src/index.ts";
import { clearDimensionsCache, readMediaDimensions } from "../packages/engine/src/canvas/dimensions.ts";
import { engineHomeTag } from "../packages/engine/src/canvas/store.ts";
import { latestCanvasCover, ProjectRegistry } from "../packages/engine/src/project/registry.ts";
import { EngineCallError, EngineClient } from "../packages/client/src/index.ts";
import type { CanvasBoardData, CanvasChangedEvent, EngineEvent } from "../packages/protocol/src/index.ts";
import { zipFiles } from "../apps/web/src/zip.ts";
import { cloneNodeForDuplicate } from "../apps/web/src/pages/canvas-drag.ts";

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
  job("j2", "ship", "succeeded", "2026-12-04T14:45:00.000Z", { run: { files: [{ assetId: "asset-ship" }] }, by: "agent" });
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
  const shipFile = path.join(project, ".ohmygame/media/generated/ship.png");
  writeFileSync(shipFile, "png");
  const shipStat = statSync(shipFile);
  expect((await board()).data.assets).toEqual({
    "asset-ship": { path: ".ohmygame/media/generated/ship.png", name: "ship.png", bytes: 3, mtimeMs: Math.trunc(shipStat.mtimeMs) },
  });
  // An asset path outside the project is treated as missing rather than probing outside `root`.
  const outside = path.join(temp, "outside.png");
  writeFileSync(outside, "png");
  writeFileSync(path.join(project, ".ohmygame/assets.json"), JSON.stringify({ version: 2, assets: { "asset-ship": { name: "outside.png", path: "../outside.png" } } }));
  expect((await board()).data.assets).toEqual({ "asset-ship": { path: "../outside.png", name: "outside.png", missing: true } });
  writeFileSync(path.join(project, ".ohmygame/assets.json"), JSON.stringify({ version: 2, assets: { "asset-ship": { name: "ship.png", path: ".ohmygame/media/generated/ship.png" } } }));
  expect(data.runs).toEqual({
    ship: { status: "succeeded", at: "2026-12-04T14:45:00.000Z", by: "agent" },
    enemy: { status: "failed", at: "2026-12-04T14:46:00.000Z", error: "The model refused" },
  });
  // What the successful runs made, oldest first; the failed ones made nothing.
  expect(data.versions).toEqual({
    ship: [
      { assetId: "asset-ship-1", at: "2026-12-04T14:40:00.000Z" },
      { assetId: "asset-ship", at: "2026-12-04T14:45:00.000Z", by: "agent" },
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
  await expect(edit([{ op: "add", type: "document", path: "docs/plan.md", markdown: "x" }])).rejects.toMatchObject({ body: { message: expect.stringContaining("edit the Markdown file directly") } });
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

  // Main design document lives in ohmygame.json (`project_design`), and file_rename keeps ohmygame.json and canvas document nodes (including clearing stale titles) in sync.
  expect((await board()).data.mainDocument).toBeUndefined();
  await edit([{ op: "update", id: "d4", title: "Old plan title" }]);
  await client.run("project_design", { path: "docs/plan.md" });
  expect(file("ohmygame.json").design).toBe("docs/plan.md");
  expect((await board()).data.mainDocument).toBe("docs/plan.md");
  await client.run("file_rename", { path: "docs/plan.md", name: "game-design.md" });
  expect(file("ohmygame.json").design).toBe("docs/game-design.md");
  const renamedNode = file(`.ohmygame/canvas/boards/${BOARD}.json`).nodes.find((node: { id: string }) => node.id === "d4");
  expect(renamedNode.data.path).toBe("docs/game-design.md");
  expect(renamedNode.title).toBeUndefined();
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
  const boards = async (input: Record<string, unknown>) => client.run("canvas_boards", input);
  // Fresh project with no canvas yet: invalid rename fails without creating an empty canvas, and first --add creates exactly one named board.
  await expect(boards({ board: "nope", rename: "x" })).rejects.toMatchObject({ body: { code: "not_found" } });
  expect(existsSync(path.join(project, ".ohmygame/canvas"))).toBe(false);
  const firstNamed = await boards({ add: "  Characters " });
  const firstId = (firstNamed.data as { board: string }).board;
  expect(firstNamed.text).toBe(`Added board ${firstId} "Characters".`);
  expect(file(".ohmygame/canvas/index.json").boards).toEqual([{ id: firstId, name: "Characters" }]);
  // With a single board, --rename may omit --board; --move and --remove still require --board.
  expect((await boards({ rename: "Cast" })).text).toBe(`Renamed board ${firstId} "Cast".`);
  expect(file(".ohmygame/canvas/index.json").boards).toEqual([{ id: firstId, name: "Cast" }]);
  await expect(boards({ move: "up" })).rejects.toMatchObject({ body: { message: "Say which board with --board." } });
  await expect(boards({ remove: true })).rejects.toMatchObject({ body: { message: "Say which board with --board." } });

  // Multi-board operations.
  rmSync(path.join(project, ".ohmygame/canvas"), { recursive: true, force: true });
  seed();
  const added = await boards({ add: "  Bosses " });
  const id = (added.data as { board: string }).board;
  expect(added.text).toBe(`Added board ${id} "Bosses".`);
  expect(file(`.ohmygame/canvas/boards/${id}.json`)).toEqual({ id, version: 2, viewport: { width: 1280, height: 720 }, nodes: [], edges: [] });
  // With multiple boards, --rename requires --board.
  await expect(boards({ rename: "x" })).rejects.toMatchObject({ body: { message: "Say which board with --board." } });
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
  // The page shows each one's size and mtime, or how much a folder holds.
  expect(data.files).toEqual({
    ".ohmygame/media/files/level.pdf": { bytes: 8, mtimeMs: expect.any(Number) },
    ".ohmygame/media/files/Tiles": { items: 1 },
    "maps/one.tmx": { bytes: 6, mtimeMs: expect.any(Number) },
    ".ohmygame/media/files/Sounds": { items: 2 },
  });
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

test("file_write --base three-way merges non-overlapping concurrent edits and conflicts on overlap", async () => {
  const base = "# Design\n\n## Intro\nOld intro\n\n## Rules\nOld rules\n";
  const disk = "# Design\n\n## Intro\nAgent intro\n\n## Rules\nOld rules\n";
  const user = "# Design\n\n## Intro\nOld intro\n\n## Rules\nPlayer rules\n";
  const expected = "# Design\n\n## Intro\nAgent intro\n\n## Rules\nPlayer rules\n";
  write("docs/design.md", disk);

  const merged = await client.run("file_write", { path: "docs/design.md", content: user, base });
  expect(merged.text).toBe("Merged and saved docs/design.md.");
  expect(merged.data).toMatchObject({ path: "docs/design.md", merged: true, content: expected, bytes: Buffer.byteLength(expected, "utf8") });
  expect(readFileSync(path.join(project, "docs/design.md"), "utf8")).toBe(expected);

  // Overlapping edit against the same base fails with conflict and leaves disk untouched.
  const overlapping = "# Design\n\n## Intro\nDifferent intro\n\n## Rules\nOld rules\n";
  await expect(client.run("file_write", { path: "docs/design.md", content: overlapping, base })).rejects.toMatchObject({ body: { code: "conflict" } });
  expect(readFileSync(path.join(project, "docs/design.md"), "utf8")).toBe(expected);

  // CRLF on disk stays CRLF even when incoming comes normalized to LF.
  write("docs/crlf.md", "A\r\nb\r\nc\r\n");
  const crlf = await client.run("file_write", { path: "docs/crlf.md", content: "a\nb\nC\n", base: "a\r\nb\r\nc\r\n" });
  expect(crlf.data).toMatchObject({ merged: true, content: "A\r\nb\r\nC\r\n" });
  expect(readFileSync(path.join(project, "docs/crlf.md"), "utf8")).toBe("A\r\nb\r\nC\r\n");
});

test("canvas import and edit treat .svg files as image nodes and image references", async () => {
  const outside = path.join(temp, "vectors");
  mkdirSync(outside, { recursive: true });
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>';
  writeFileSync(path.join(outside, "badge.svg"), svg);
  write("art/icon.svg", svg);

  const imported = await client.run("canvas_import", { files: [path.join(outside, "badge.svg"), "art/icon.svg"] });
  expect(imported.text).toContain('(image "badge.svg")');
  expect(imported.text).toContain('(image "icon.svg")');
  const importedBoard = (await board()).data;
  expect(importedBoard.board!.nodes.map((node) => [node.type, node.title])).toEqual([
    ["image", "badge"],
    ["image", "icon"],
  ]);
  const paths = importedBoard.board!.nodes.map((node) => importedBoard.assets[node.data.assetId as string]?.path);
  expect(paths).toEqual([".ohmygame/media/imported/badge.svg", "art/icon.svg"]);

  await client.run("canvas_edit", {
    edits: [
      { op: "add", id: "vec-asset", type: "asset", path: "art/icon.svg" },
      { op: "add", id: "vec-ref", type: "image", data: { prompt: "remix", images: [{ type: "library", path: "art/icon.svg" }] } },
    ],
  });
  const after = (await board()).data;
  expect(after.board!.nodes.find((node) => node.id === "vec-asset")?.data.mediaType).toBe("image");
  const refs = after.board!.nodes.find((node) => node.id === "vec-ref")?.data.images as { type: string; assetId: string }[];
  expect(refs.map((entry) => after.assets[entry.assetId]?.path)).toEqual(["art/icon.svg"]);
});

test("cached job record reads reflect added, updated, corrupted, and deleted job files and parallel readCanvas handles many nodes", async () => {
  seed();
  const initial = (await board()).data;
  expect(initial.runs.ship).toEqual({ status: "succeeded", at: "2026-12-04T14:45:00.000Z", by: "agent" });
  expect(initial.versions.ship).toHaveLength(2);

  // Adding a new job file appears immediately on the next read (live jobId exposure is guarded in test/generate.test.ts).
  job("j4", "ship", "running", "2026-12-04T14:50:00.000Z");
  expect((await board()).data.runs.ship).toEqual({ status: "running", at: "2026-12-04T14:50:00.000Z" });

  // An orphaned running record with a dead/unknown engine jobId is reconciled to failed on read and persisted to disk.
  job("j4-orphan", "ship", "running", "2026-12-04T14:50:30.000Z", { jobId: "eng-4" });
  expect((await board()).data.runs.ship).toEqual({
    status: "failed",
    at: "2026-12-04T14:50:30.000Z",
    error: "Generation was interrupted before it finished.",
  });
  expect(JSON.parse(readFileSync(path.join(project, ".ohmygame/jobs/j4-orphan.json"), "utf8"))).toMatchObject({
    status: "failed",
    error: "Generation was interrupted before it finished.",
  });
  rmSync(path.join(project, ".ohmygame/jobs/j4-orphan.json"));

  // Updating an existing job file in place (including transitioning status) invalidates its cache entry.
  job("j4", "ship", "succeeded", "2026-12-04T14:50:00.000Z", { run: { files: [{ assetId: "asset-ship-3", path: "ship3.png" }] } });
  const afterUpdate = (await board()).data;
  expect(afterUpdate.runs.ship).toEqual({ status: "succeeded", at: "2026-12-04T14:50:00.000Z" });
  expect(afterUpdate.versions.ship?.map((entry) => entry.assetId)).toEqual(["asset-ship-1", "asset-ship", "asset-ship-3"]);

  // Corrupting a job file skips it cleanly; fixing it restores it.
  write(".ohmygame/jobs/j4.json", "{ broken");
  expect((await board()).data.versions.ship?.map((entry) => entry.assetId)).toEqual(["asset-ship-1", "asset-ship"]);
  job("j4", "ship", "failed", "2026-12-04T14:51:00.000Z", { error: "boom" });
  expect((await board()).data.runs.ship).toEqual({ status: "failed", at: "2026-12-04T14:51:00.000Z", error: "boom" });

  // Deleting a job file evicts it from the cache.
  rmSync(path.join(project, ".ohmygame/jobs/j4.json"));
  expect((await board()).data.runs.ship).toEqual({ status: "succeeded", at: "2026-12-04T14:45:00.000Z", by: "agent" });

  // Deleting the whole jobs folder clears cached entries cleanly.
  rmSync(path.join(project, ".ohmygame/jobs"), { recursive: true, force: true });
  const noJobs = (await board()).data;
  expect(noJobs.runs).toEqual({});
  expect(noJobs.versions).toEqual({});

  // Bounded-concurrency readCanvas reads >16 assets, documents, files, and tables accurately.
  const manyNodes: unknown[] = [];
  const manyAssets: Record<string, { name: string; path: string }> = {};
  for (let i = 0; i < 20; i++) {
    write(`docs/doc-${i}.md`, `# Doc ${i}`);
    write(`files/f-${i}.bin`, "x".repeat(i + 1));
    write(`.ohmygame/media/img-${i}.png`, "png");
    write(`.ohmygame/canvas/tables/t-${i}.json`, { version: 1, id: `t-${i}`, title: `T${i}`, columns: [{ id: "c1", title: "Name", type: "text" }], rows: [] });
    manyAssets[`a-${i}`] = { name: `img-${i}.png`, path: `.ohmygame/media/img-${i}.png` };
    manyNodes.push(
      { id: `d-${i}`, type: "document", position: { x: 0, y: 0 }, data: { path: `docs/doc-${i}.md` } },
      { id: `f-${i}`, type: "file", position: { x: 0, y: 0 }, data: { path: `files/f-${i}.bin` } },
      { id: `m-${i}`, type: "image", position: { x: 0, y: 0 }, data: { assetId: `a-${i}` } },
      { id: `tb-${i}`, type: "table", position: { x: 0, y: 0 }, data: { tableId: `t-${i}` } },
    );
  }
  write(".ohmygame/assets.json", { version: 2, assets: manyAssets });
  write(`.ohmygame/canvas/boards/${BOARD}.json`, { version: 2, viewport: { width: 1280, height: 720 }, nodes: manyNodes, edges: [] });
  const loaded = (await board()).data;
  expect(Object.keys(loaded.documents)).toHaveLength(20);
  expect(Object.keys(loaded.files)).toHaveLength(20);
  expect(Object.keys(loaded.assets)).toHaveLength(20);
  expect(Object.keys(loaded.tables)).toHaveLength(20);
  expect(loaded.documents["docs/doc-19.md"]).toEqual({ markdown: "# Doc 19" });
  expect(loaded.files["files/f-19.bin"]).toEqual({ bytes: 20, mtimeMs: expect.any(Number) });
  expect(loaded.assets["a-19"]).toEqual({ name: "img-19.png", path: ".ohmygame/media/img-19.png", bytes: 3, mtimeMs: expect.any(Number) });
  expect(loaded.tables["t-19"]?.title).toBe("T19");
});

test("canvas reconciles orphaned running jobs (dead PIDs, same-home PID reuse, legacy jobIds) without touching live foreign engines or newer-version files", async () => {
  seed();
  const dead = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  const deadPid = dead.pid!;
  await new Promise<void>((resolve) => dead.once("exit", () => resolve()));

  const live = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  const livePid = live.pid!;
  try {
    const recent = new Date().toISOString();
    // 1. Dead PID from a crashed engine reconciles to failed.
    job("dead-engine", "ship", "running", "2026-12-04T15:00:00.000Z", { jobId: "old-job-1", pid: deadPid });
    // 2. Live foreign engine (different engine home tag, recent createdAt) stays running AND omits un-cancellable foreign jobId.
    job("live-peer", "enemy", "running", recent, { jobId: "peer-job-1", pid: livePid, engine: "foreign00000" });

    const data = (await board()).data;
    expect(data.runs.ship).toEqual({
      status: "failed",
      at: "2026-12-04T15:00:00.000Z",
      error: "Generation was interrupted before it finished.",
    });
    expect(data.runs.enemy).toEqual({
      status: "running",
      at: recent,
    });

    // `canvas_read` reflects the reconciled state.
    const summary = (await client.run("canvas_read", {})).text;
    expect(summary).toContain("ship image");
    expect(summary).toContain("[last run failed: Generation was interrupted before it finished.]");
    expect(summary).toContain("enemy image");
    expect(summary).toContain("[generating]");

    // 3. Same-home record with a reused live PID still reconciles because engine.lock forbids two engines per home.
    const ourHomeTag = engineHomeTag(path.join(temp, "home"));
    job("reused-pid", "ship", "running", recent, { jobId: "old-home-job", pid: livePid, engine: ourHomeTag });
    expect((await board()).data.runs.ship).toEqual({
      status: "failed",
      at: recent,
      error: "Generation was interrupted before it finished.",
    });

    // 4. Newer-version (`version: 2`) or malformed (`version: "2"`) records are never overwritten on disk (docs/compatibility.md).
    const futureFile = path.join(project, ".ohmygame/jobs/future-ver.json");
    const futurePayload = {
      version: 2,
      id: "future-ver",
      jobId: "future-job",
      pid: deadPid,
      status: "running",
      createdAt: "2099-01-01T00:00:00.000Z",
      context: { boardId: BOARD, nodeId: "ship" },
    };
    const malformedFile = path.join(project, ".ohmygame/jobs/malformed-ver.json");
    const malformedPayload = {
      version: "2",
      id: "malformed-ver",
      jobId: "malformed-job",
      pid: deadPid,
      status: "running",
      createdAt: "2099-01-01T00:00:00.000Z",
      context: { boardId: BOARD, nodeId: "ship" },
    };
    write(".ohmygame/jobs/future-ver.json", futurePayload);
    write(".ohmygame/jobs/malformed-ver.json", malformedPayload);
    await board();
    expect(JSON.parse(readFileSync(futureFile, "utf8"))).toEqual(futurePayload);
    expect(JSON.parse(readFileSync(malformedFile, "utf8"))).toEqual(malformedPayload);
  } finally {
    live.kill("SIGKILL");
  }
});

function pngChunk(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(body.length, 0);
  header.write(type, 4, "ascii");
  const typeAndBody = Buffer.concat([header.subarray(4, 8), body]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndBody) >>> 0, 0);
  return Buffer.concat([header, body, crc]);
}

function makePng(width: number, height: number, exif?: Buffer, options?: { idatChunks?: Buffer[]; trailingExif?: Buffer }): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    ...(exif ? [pngChunk("eXIf", exif)] : []),
    ...(options?.idatChunks ?? []).map((chunk) => pngChunk("IDAT", chunk)),
    ...(options?.trailingExif ? [pngChunk("eXIf", options.trailingExif)] : []),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeExifTiff(orientation: number, littleEndian = true, extraPadding = 0): Buffer {
  const buf = Buffer.alloc(8 + 2 + 12 + 4 + extraPadding);
  buf.write(littleEndian ? "II" : "MM", 0, "ascii");
  const w16 = (v: number, at: number) => (littleEndian ? buf.writeUInt16LE(v, at) : buf.writeUInt16BE(v, at));
  const w32 = (v: number, at: number) => (littleEndian ? buf.writeUInt32LE(v, at) : buf.writeUInt32BE(v, at));
  w16(42, 2);
  w32(8, 4);
  w16(1, 8);
  w16(0x0112, 10);
  w16(3, 12);
  w32(1, 14);
  w16(orientation, 18);
  return buf;
}

function makeJpeg(width: number, height: number, options: { sof?: number; orientation?: number; padding?: number } = {}): Buffer {
  const segments: Buffer[] = [Buffer.from([0xff, 0xd8])];
  if (options.orientation !== undefined) {
    const tiff = makeExifTiff(options.orientation, true, options.padding ?? 0);
    const app1Body = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
    const app1 = Buffer.alloc(4);
    app1[0] = 0xff;
    app1[1] = 0xe1;
    app1.writeUInt16BE(app1Body.length + 2, 2);
    segments.push(app1, app1Body);
  }
  const sof = Buffer.alloc(11);
  sof[0] = 0xff;
  sof[1] = options.sof ?? 0xc0;
  sof.writeUInt16BE(9, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 3;
  segments.push(sof, Buffer.from([0xff, 0xd9]));
  return Buffer.concat(segments);
}

function makeWebp(kind: "VP8 " | "VP8L" | "VP8X", width: number, height: number): Buffer {
  const head = Buffer.alloc(30);
  head.write("RIFF", 0, "ascii");
  head.writeUInt32LE(22, 4);
  head.write("WEBP", 8, "ascii");
  head.write(kind, 12, "ascii");
  head.writeUInt32LE(10, 16);
  if (kind === "VP8 ") {
    head[23] = 0x9d;
    head[24] = 0x01;
    head[25] = 0x2a;
    head.writeUInt16LE(width & 0x3fff, 26);
    head.writeUInt16LE(height & 0x3fff, 28);
  } else if (kind === "VP8L") {
    head[20] = 0x2f;
    const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
    head.writeUInt32LE(bits >>> 0, 21);
  } else {
    head.writeUIntLE(width - 1, 24, 3);
    head.writeUIntLE(height - 1, 27, 3);
  }
  return head;
}

function makeGif(width: number, height: number, version: "GIF87a" | "GIF89a" = "GIF89a"): Buffer {
  const buf = Buffer.alloc(13);
  buf.write(version, 0, "ascii");
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

function mp4Box(type: string, ...children: Buffer[]): Buffer {
  const body = Buffer.concat(children);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length, 0);
  header.write(type, 4, "ascii");
  return Buffer.concat([header, body]);
}

function makeMp4(width: number, height: number, options: { rotated?: boolean; viaStsdOnly?: boolean } = {}): Buffer {
  const tkhd = Buffer.alloc(84);
  const matrix = options.rotated ? [0, 65536, 0, -65536, 0, 0, 0, 0, 0x40000000] : [65536, 0, 0, 0, 65536, 0, 0, 0, 0x40000000];
  matrix.forEach((value, index) => tkhd.writeInt32BE(value, 40 + index * 4));
  if (!options.viaStsdOnly) {
    tkhd.writeUInt32BE(width * 65536, 76);
    tkhd.writeUInt32BE(height * 65536, 80);
  }
  const stsdHeader = Buffer.alloc(8);
  stsdHeader.writeUInt32BE(1, 4);
  const entry = Buffer.alloc(40);
  entry.writeUInt32BE(40, 0);
  entry.write("avc1", 4, "ascii");
  entry.writeUInt16BE(width, 32);
  entry.writeUInt16BE(height, 34);
  const mdia = mp4Box("mdia", mp4Box("minf", mp4Box("stbl", mp4Box("stsd", stsdHeader, entry))));
  const audio = mp4Box("trak", mp4Box("tkhd", Buffer.alloc(84)));
  return Buffer.concat([mp4Box("ftyp", Buffer.from("isom")), mp4Box("mdat", Buffer.alloc(32)), mp4Box("moov", mp4Box("mvhd", Buffer.alloc(100)), audio, mp4Box("trak", mp4Box("tkhd", tkhd), mdia))]);
}

test("readMediaDimensions probes PNG, JPEG, WebP, GIF, MP4/MOV, and SVG headers without decoding and rejects malformed files", async () => {
  const dir = path.join(temp, "media-dims");
  mkdirSync(dir, { recursive: true });
  const firstIdat = Buffer.alloc(4096, 0x42);
  const largeIdat = Buffer.alloc(180_000, 0x41);
  // Put a bogus "eXIf" sequence inside the SECOND IDAT so `tailStart = Math.max(next, size - PNG_TAIL_BYTES)` actually scans it.
  Buffer.from([0, 0, 0, 26, 0x65, 0x58, 0x49, 0x66]).copy(largeIdat, largeIdat.length - 1024);
  makeExifTiff(6, false).copy(largeIdat, largeIdat.length - 1016);
  const oversizedExif = makeExifTiff(6, false, 70_000);
  const truncatedLargePng = makePng(2880, 1440, undefined, { idatChunks: [firstIdat, largeIdat] });
  const cases: [string, Buffer | string, { width: number; height: number } | undefined][] = [
    ["plain.png", makePng(640, 480), { width: 640, height: 480 }],
    ["rotated.png", makePng(640, 480, makeExifTiff(6, false)), { width: 480, height: 640 }],
    ["large-unrotated.png", makePng(2880, 1440, undefined, { idatChunks: [firstIdat, largeIdat] }), { width: 2880, height: 1440 }],
    ["large-trailing-exif.png", makePng(2880, 1440, undefined, { idatChunks: [firstIdat, largeIdat], trailingExif: makeExifTiff(6, false) }), { width: 1440, height: 2880 }],
    ["large-oversized-exif.png", makePng(2880, 1440, undefined, { idatChunks: [firstIdat, largeIdat], trailingExif: oversizedExif }), { width: 1440, height: 2880 }],
    ["truncated-large.png", truncatedLargePng.subarray(0, truncatedLargePng.length - 64), undefined],
    ["baseline.jpg", makeJpeg(1280, 720, { sof: 0xc0 }), { width: 1280, height: 720 }],
    ["progressive.jpg", makeJpeg(800, 600, { sof: 0xc2 }), { width: 800, height: 600 }],
    ["rotated-large-exif.jpg", makeJpeg(1600, 900, { orientation: 6, padding: 12_000 }), { width: 900, height: 1600 }],
    ["wrong-ext.webp", makeJpeg(320, 240), { width: 320, height: 240 }],
    ["lossy.webp", makeWebp("VP8 ", 512, 384), { width: 512, height: 384 }],
    ["lossless.webp", makeWebp("VP8L", 256, 128), { width: 256, height: 128 }],
    ["extended.webp", makeWebp("VP8X", 1920, 1080), { width: 1920, height: 1080 }],
    ["anim87.gif", makeGif(320, 200, "GIF87a"), { width: 320, height: 200 }],
    ["anim89.gif", makeGif(400, 300, "GIF89a"), { width: 400, height: 300 }],
    ["clip.mp4", makeMp4(1920, 1080), { width: 1920, height: 1080 }],
    ["portrait.mov", makeMp4(1920, 1080, { rotated: true }), { width: 1080, height: 1920 }],
    ["stsd-fallback.mp4", makeMp4(1280, 720, { viaStsdOnly: true }), { width: 1280, height: 720 }],
    ["explicit.svg", '<svg xmlns="http://www.w3.org/2000/svg" width="600px" height="400px"></svg>', { width: 600, height: 400 }],
    ["viewbox.svg", '\uFEFF<?xml version="1.0"?><svg viewBox="0 0 1024 512" width="100%"></svg>', { width: 1024, height: 512 }],
    ["partial.svg", '<svg width="300" viewBox="0 0 600 300"></svg>', { width: 300, height: 150 }],
    ["truncated.png", makePng(100, 100).subarray(0, 24), undefined],
    ["bad-vp8.webp", Buffer.from("RIFF\x16\x00\x00\x00WEBPVP8 \x0a\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00", "latin1"), undefined],
    ["zero.gif", makeGif(0, 100), undefined],
    ["garbage.png", "not an image at all", undefined],
    ["empty.jpg", Buffer.alloc(0), undefined],
  ];
  for (const [name, content, expected] of cases) {
    const full = path.join(dir, name);
    writeFileSync(full, content);
    expect(await readMediaDimensions(full), name).toEqual(expected);
  }
  expect(await readMediaDimensions(path.join(dir, "does-not-exist.png"))).toBeUndefined();

  // Overwriting a cached file with different dimensions invalidates the stat-keyed cache.
  const mutable = path.join(dir, "mutable.png");
  writeFileSync(mutable, makePng(200, 100));
  expect(await readMediaDimensions(mutable)).toEqual({ width: 200, height: 100 });
  writeFileSync(mutable, makePng(400, 300, makeExifTiff(1)));
  expect(await readMediaDimensions(mutable)).toEqual({ width: 400, height: 300 });

  // Parse errors are never negatively cached, while definitively recognized non-dimension containers (GLB/WAV/MP3/OGG/FLAC/M4A) are.
  const repairing = path.join(dir, "repairing.png");
  const validPng = makePng(320, 240);
  writeFileSync(repairing, Buffer.alloc(validPng.length));
  const repairingStat = statSync(repairing);
  expect(await readMediaDimensions(repairing, repairingStat)).toBeUndefined();
  writeFileSync(repairing, validPng);
  expect(await readMediaDimensions(repairing, repairingStat)).toEqual({ width: 320, height: 240 });

  const glbHeader = Buffer.alloc(36);
  glbHeader.write("glTF", 0, "ascii");
  glbHeader.writeUInt32LE(2, 4);
  glbHeader.writeUInt32LE(glbHeader.length, 8);
  const hdlrBox = (handler: string) => {
    const body = Buffer.alloc(12);
    body.write(handler, 8, "ascii");
    return mp4Box("hdlr", body);
  };
  const audioM4a = Buffer.concat([
    mp4Box("ftyp", Buffer.from("M4A ")),
    mp4Box("moov", mp4Box("mvhd", Buffer.alloc(100)), mp4Box("trak", mp4Box("tkhd", Buffer.alloc(84)), mp4Box("mdia", hdlrBox("soun")))),
  ]);
  const unknownVideoMp4 = Buffer.concat([
    mp4Box("ftyp", Buffer.from("isom")),
    mp4Box("moov", mp4Box("mvhd", Buffer.alloc(100)), mp4Box("trak", mp4Box("tkhd", Buffer.alloc(84)), mp4Box("mdia", hdlrBox("vide")))),
  ]);
  const unsupported: [string, Buffer][] = [
    ["mesh.glb", glbHeader],
    ["hit.wav", Buffer.concat([Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt ", "latin1"), Buffer.alloc(24)])],
    ["bgm.mp3", Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10]), Buffer.alloc(24)])],
    ["voice.ogg", Buffer.concat([Buffer.from("OggS\x00", "latin1"), Buffer.alloc(24)])],
    ["loop.flac", Buffer.concat([Buffer.from("fLaC", "ascii"), Buffer.alloc(24)])],
    ["audio-only.m4a", audioM4a],
  ];
  for (const [name, bytes] of unsupported) {
    const full = path.join(dir, name);
    writeFileSync(full, bytes);
    const initialStat = statSync(full);
    expect(await readMediaDimensions(full, initialStat), name).toBeUndefined();
    // Overwrite with a valid PNG while passing the original stat: a cache hit must return undefined without re-opening.
    writeFileSync(full, validPng);
    expect(await readMediaDimensions(full, initialStat), `${name} cached`).toBeUndefined();
    // Passing fresh stat (or clearing cache) invalidates the negative entry and reads the new file.
    expect(await readMediaDimensions(full), `${name} invalidated`).toEqual({ width: 320, height: 240 });
  }
  // Unrecognized video tracks (hdlr = "vide" without known codec dimensions) are NOT negatively cached.
  const unknownVideoPath = path.join(dir, "unknown-video.mp4");
  writeFileSync(unknownVideoPath, unknownVideoMp4);
  const unknownVideoStat = statSync(unknownVideoPath);
  expect(await readMediaDimensions(unknownVideoPath, unknownVideoStat)).toBeUndefined();
  writeFileSync(unknownVideoPath, validPng);
  expect(await readMediaDimensions(unknownVideoPath, unknownVideoStat)).toEqual({ width: 320, height: 240 });

  clearDimensionsCache(dir);
  expect(await readMediaDimensions(repairing)).toEqual({ width: 320, height: 240 });
});

test("canvas_board surfaces probed width and height on media assets", async () => {
  seed();
  mkdirSync(path.join(project, ".ohmygame/media/generated"), { recursive: true });
  const png = makePng(1024, 768);
  writeFileSync(path.join(project, ".ohmygame/media/generated/ship.png"), png);
  const data = (await board()).data;
  expect(data.assets["asset-ship"]).toEqual({
    path: ".ohmygame/media/generated/ship.png",
    name: "ship.png",
    bytes: png.length,
    mtimeMs: expect.any(Number),
    width: 1024,
    height: 768,
  });
});

test("Asset Canvas projects fall back to the most recent existing canvas image as their cover", async () => {
  const registry = ProjectRegistry.for(path.join(temp, "home"));
  await registry.record(project, { force: true });
  const listedCover = async () => (await registry.list()).find((entry) => entry.root === project)?.cover;
  expect(await listedCover()).toBeUndefined();

  // Seed two boards with multiple images (including a deleted newer node, an unrelated unreferenced image, and a non-image asset).
  write(".ohmygame/canvas/index.json", {
    version: 1,
    boards: [
      { id: BOARD, name: "Board 1" },
      { id: "second", name: "Board 2" },
    ],
  });
  write(`.ohmygame/canvas/boards/${BOARD}.json`, {
    version: 2,
    viewport: { width: 1280, height: 720 },
    nodes: [
      image("old", "Old Hero", "asset-old"),
      { id: "clip", type: "asset", position: { x: 0, y: 0 }, data: { mediaType: "video", assetId: "asset-video" } },
      image("gone", "Deleted", "asset-gone"),
    ],
    edges: [],
  });
  write(".ohmygame/canvas/boards/second.json", {
    version: 2,
    viewport: { width: 1280, height: 720 },
    nodes: [
      { id: "fresh", type: "asset", position: { x: 0, y: 0 }, data: { mediaType: "image", assetId: "asset-fresh" } },
      image("escape", "Outside", "asset-escape"),
      image("link", "Symlink", "asset-link"),
    ],
    edges: [],
  });

  const oldPath = path.join(project, ".ohmygame/media/generated/old.png");
  const freshPath = path.join(project, ".ohmygame/media/generated/fresh.webp");
  const unrefPath = path.join(project, ".ohmygame/media/generated/unreferenced.png");
  const videoPath = path.join(project, ".ohmygame/media/generated/clip.mp4");
  const outsidePath = path.join(temp, "outside-secret.png");
  mkdirSync(path.dirname(oldPath), { recursive: true });
  writeFileSync(oldPath, makePng(64, 64));
  writeFileSync(freshPath, makeWebp("VP8 ", 64, 64));
  writeFileSync(unrefPath, makePng(64, 64));
  writeFileSync(videoPath, "mp4");
  writeFileSync(outsidePath, makePng(64, 64));
  const linkPath = path.join(project, ".ohmygame/media/generated/escape-link.png");
  symlinkSync(outsidePath, linkPath);

  utimesSync(oldPath, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
  utimesSync(freshPath, new Date("2026-01-02T00:00:00Z"), new Date("2026-01-02T00:00:00Z"));
  utimesSync(unrefPath, new Date("2026-01-09T00:00:00Z"), new Date("2026-01-09T00:00:00Z"));
  utimesSync(outsidePath, new Date("2026-01-10T00:00:00Z"), new Date("2026-01-10T00:00:00Z"));

  write(".ohmygame/assets.json", {
    version: 2,
    assets: {
      "asset-old": { name: "old.png", path: ".ohmygame/media/generated/old.png" },
      "asset-fresh": { name: "fresh.webp", path: ".ohmygame/media/generated/fresh.webp" },
      "asset-gone": { name: "gone.png", path: ".ohmygame/media/generated/gone.png" },
      "asset-video": { name: "clip.mp4", path: ".ohmygame/media/generated/clip.mp4" },
      "asset-escape": { name: "outside-secret.png", path: "../outside-secret.png" },
      "asset-link": { name: "escape-link.png", path: ".ohmygame/media/generated/escape-link.png" },
      "asset-unref": { name: "unreferenced.png", path: ".ohmygame/media/generated/unreferenced.png" },
    },
  });

  // Picks the newest existing on-board image inside the project (ignoring deleted, non-image, unreferenced, and outside/symlinked files).
  expect(await latestCanvasCover(project)).toBe(freshPath);
  expect(await listedCover()).toBe(freshPath);

  // Removing the newest image falls back cleanly to the earlier on-board image.
  rmSync(freshPath);
  expect(await listedCover()).toBe(oldPath);

  // Adding a newer image to the board invalidates the cached board/asset candidate list cleanly.
  const addedPath = path.join(project, ".ohmygame/media/generated/added.png");
  writeFileSync(addedPath, makePng(64, 64));
  utimesSync(addedPath, new Date("2026-01-04T00:00:00Z"), new Date("2026-01-04T00:00:00Z"));
  write(".ohmygame/assets.json", {
    version: 2,
    assets: {
      "asset-old": { name: "old.png", path: ".ohmygame/media/generated/old.png" },
      "asset-added": { name: "added.png", path: ".ohmygame/media/generated/added.png" },
    },
  });
  write(`.ohmygame/canvas/boards/${BOARD}.json`, {
    version: 2,
    viewport: { width: 1280, height: 720 },
    nodes: [
      image("old", "Old Hero", "asset-old"),
      image("added", "Added", "asset-added"),
    ],
    edges: [],
  });
  expect(await listedCover()).toBe(addedPath);

  // A playtest screenshot takes precedence over the canvas fallback, and an explicit cover takes precedence over both.
  const shotPath = path.join(project, ".ohmygame/playtest/2026-01-03/1.jpg");
  mkdirSync(path.dirname(shotPath), { recursive: true });
  writeFileSync(shotPath, "jpg");
  expect(await listedCover()).toBe(shotPath);

  const explicitPath = path.join(project, "art/cover.png");
  mkdirSync(path.dirname(explicitPath), { recursive: true });
  writeFileSync(explicitPath, makePng(32, 32));
  write("ohmygame.json", { cover: "art/cover.png" });
  expect(await listedCover()).toBe(explicitPath);
});

test("canvas edit stages asset writes atomically, rejects malformed edits, spreads group children, and preserves concurrent fields on undo", async () => {
  writeFileSync(path.join(project, "sprite.png"), "png");
  // Failed batch after an asset add must not leak entries into `.ohmygame/assets.json`.
  await expect(
    edit([
      { op: "add", id: "pic", type: "asset", path: "sprite.png" },
      { op: "update", id: "missing", title: "boom" },
    ]),
  ).rejects.toMatchObject({ body: { code: "invalid_input" } });
  expect(existsSync(path.join(project, ".ohmygame/assets.json"))).toBe(false);

  // Malformed numeric id and null data are rejected cleanly.
  await expect(edit([{ op: "add", id: 123, type: "text", data: { text: "bad" } }])).rejects.toMatchObject({ body: { code: "invalid_input" } });
  await edit([{ op: "add", id: "hero", type: "image", title: "Old title", data: { prompt: "knight" } }]);
  await expect(edit([{ op: "update", id: "hero", data: null }])).rejects.toMatchObject({ body: { code: "invalid_input" } });

  // Unpositioned children added inside the same group get distinct non-overlapping positions.
  await edit([
    { op: "add", id: "grp", type: "group", title: "Sprites", position: { x: 0, y: 0 }, width: 900, height: 800 },
    { op: "add", id: "c1", type: "text", parentId: "grp", data: { text: "one" } },
    { op: "add", id: "c2", type: "text", parentId: "grp", data: { text: "two" } },
  ]);
  const grpNodes = (await board()).data.board!.nodes;
  const c1 = grpNodes.find((node) => node.id === "c1")!;
  const c2 = grpNodes.find((node) => node.id === "c2")!;
  expect(c1.position).toEqual({ x: 40, y: 60 });
  expect(c2.position.y).toBeGreaterThan(c1.position.y + 180);

  // Concurrent undo safety: renaming `hero`, then attaching a generated `assetId`, then undoing the rename preserves `assetId`.
  const renamed = await edit([{ op: "update", id: "hero", title: "New title" }]);
  await edit([{ op: "update", id: "hero", data: { assetId: "generated-asset-1" } }]);
  await edit((renamed.data as { undo: unknown[] }).undo);
  const afterUndo = (await board()).data.board!.nodes.find((node) => node.id === "hero")!;
  expect(afterUndo.title).toBe("Old title");
  expect(afterUndo.data.assetId).toBe("generated-asset-1");

  // Audio starts without params. Undoing its first setting must leave another editor's later settings intact.
  await edit([
    { op: "add", id: "sound", type: "audio" },
    { op: "add", id: "unset", type: "audio" },
    { op: "add", id: "empty", type: "audio", data: { params: {} } },
  ]);
  const timed = await edit(["sound", "unset", "empty"].map((id) => ({ op: "update", id, data: { params: { seconds: 4 } } })));
  await edit([
    { op: "update", id: "sound", data: { params: { loop: true } } },
    { op: "update", id: "unset", title: "Rain" },
    { op: "update", id: "empty", title: "Thunder" },
  ]);
  const undone = await edit((timed.data as { undo: unknown[] }).undo);
  const sounds = (await board()).data.board!.nodes;
  expect(sounds.find((node) => node.id === "sound")!.data.params).toEqual({ loop: true });
  expect(sounds.find((node) => node.id === "unset")!.data).not.toHaveProperty("params");
  expect(sounds.find((node) => node.id === "empty")!.data.params).toEqual({});
  // A setting added between undo and redo must survive too.
  await edit([{ op: "update", id: "unset", data: { params: { loop: true } } }]);
  await edit((undone.data as { undo: unknown[] }).undo);
  const redone = (await board()).data.board!.nodes;
  for (const id of ["sound", "unset"]) {
    expect(redone.find((node) => node.id === id)!.data.params).toEqual({ seconds: 4, loop: true });
  }
  // Setting an optional param to `null` removes only that key via mergePatch, and undo restores it.
  await edit([{ op: "update", id: "sound", data: { params: { format: "wav", voice: "Pat" } } }]);
  const clearedVoice = await edit([{ op: "update", id: "sound", data: { params: { voice: null } } }]);
  expect((await board()).data.board!.nodes.find((node) => node.id === "sound")!.data.params).toEqual({ seconds: 4, loop: true, format: "wav" });
  await edit((clearedVoice.data as { undo: unknown[] }).undo);
  expect((await board()).data.board!.nodes.find((node) => node.id === "sound")!.data.params).toEqual({ seconds: 4, loop: true, format: "wav", voice: "Pat" });

  // Duplicating or pasting image/video nodes with cleared default params does not restore cleared defaults.
  await edit([
    { op: "add", id: "img-clear", type: "image", data: { prompt: "hero" } },
    { op: "add", id: "vid-clear", type: "video", data: { prompt: "clip" } },
  ]);
  await edit([
    { op: "update", id: "img-clear", data: { params: { aspectRatio: null } } },
    { op: "update", id: "vid-clear", data: { params: { aspectRatio: null, duration: null } } },
  ]);
  const beforeDupNodes = (await board()).data.board!.nodes;
  const clearedImg = beforeDupNodes.find((node) => node.id === "img-clear")!;
  const clearedVid = beforeDupNodes.find((node) => node.id === "vid-clear")!;
  expect(clearedImg.data.params).toEqual({ resolution: "1K" });
  expect(clearedVid.data.params).toEqual({ resolution: "720p" });
  await edit([
    cloneNodeForDuplicate(clearedImg, { x: 400, y: 100 }, { id: "img-dup" }),
    { op: "add", id: "img-paste", type: "image", position: { x: 500, y: 100 }, data: clearedImg.data },
    cloneNodeForDuplicate(clearedVid, { x: 400, y: 300 }, { id: "vid-dup" }),
    { op: "add", id: "vid-paste", type: "video", position: { x: 500, y: 300 }, data: clearedVid.data },
  ]);
  await edit([{ op: "update", id: "img-clear", data: { params: { resolution: null } } }]);
  const emptyImg = (await board()).data.board!.nodes.find((node) => node.id === "img-clear")!;
  expect(emptyImg.data.params).toEqual({});
  await edit([
    cloneNodeForDuplicate(emptyImg, { x: 600, y: 100 }, { id: "img-empty-dup" }),
    { op: "add", id: "img-empty-paste", type: "image", position: { x: 700, y: 100 }, data: emptyImg.data },
  ]);
  const afterDupNodes = (await board()).data.board!.nodes;
  expect(afterDupNodes.find((node) => node.id === "img-dup")!.data.params).toEqual({ resolution: "1K" });
  expect(afterDupNodes.find((node) => node.id === "img-paste")!.data.params).toEqual({ resolution: "1K" });
  expect(afterDupNodes.find((node) => node.id === "vid-dup")!.data.params).toEqual({ resolution: "720p" });
  expect(afterDupNodes.find((node) => node.id === "vid-paste")!.data.params).toEqual({ resolution: "720p" });
  expect(afterDupNodes.find((node) => node.id === "img-empty-dup")!.data.params).toEqual({});
  expect(afterDupNodes.find((node) => node.id === "img-empty-paste")!.data.params).toEqual({});

  // Discriminated references and model selectors revert atomically instead of mixing keys from concurrent replacements.
  await edit([
    { op: "add", id: "mesh-a", type: "model-3d" },
    { op: "add", id: "mesh-b", type: "model-3d" },
    { op: "add", id: "rig", type: "animate-3d", data: { model: { provider: "openai", id: "m-1" } } },
    { op: "add", id: "plug", type: "plugin" },
  ]);
  const connected = await edit([
    { op: "connect", from: "mesh-a", to: "rig" },
    { op: "update", id: "rig", data: { model: { id: "m-2" }, referenceMentions: { a: { type: "node", nodeId: "mesh-a" } } } },
    { op: "update", id: "plug", data: { inputs: { pic: { type: "node", nodeId: "mesh-a" } } } },
  ]);
  await edit([
    { op: "disconnect", from: "mesh-a", to: "rig" },
    { op: "disconnect", from: "mesh-a", to: "plug" },
    {
      op: "update",
      id: "rig",
      data: {
        source: { type: "library", assetId: "existing" },
        model: { provider: "google", id: "m-3" },
        referenceMentions: { a: { type: "library", assetId: "other" }, b: { type: "node", nodeId: "mesh-b" } },
      },
    },
    {
      op: "update",
      id: "plug",
      data: { inputs: { pic: { type: "library", assetId: "x" }, other: [{ type: "node", nodeId: "mesh-b" }] } },
    },
  ]);
  const undoConnected = await edit((connected.data as { undo: unknown[] }).undo);
  const afterAtomicUndo = (await board()).data.board!.nodes;
  const rigAfterUndo = afterAtomicUndo.find((node) => node.id === "rig")!;
  const plugAfterUndo = afterAtomicUndo.find((node) => node.id === "plug")!;
  expect(rigAfterUndo.data).not.toHaveProperty("source");
  expect(rigAfterUndo.data.model).toEqual({ provider: "openai", id: "m-1" });
  expect(rigAfterUndo.data.referenceMentions).toEqual({ b: { type: "node", nodeId: "mesh-b" } });
  expect(plugAfterUndo.data.inputs).toEqual({ other: [{ type: "node", nodeId: "mesh-b" }] });
  await edit((undoConnected.data as { undo: unknown[] }).undo);
  const afterAtomicRedo = (await board()).data.board!.nodes;
  const rigAfterRedo = afterAtomicRedo.find((node) => node.id === "rig")!;
  const plugAfterRedo = afterAtomicRedo.find((node) => node.id === "plug")!;
  expect(rigAfterRedo.data.source).toEqual({ type: "library", assetId: "existing" });
  expect(rigAfterRedo.data.model).toEqual({ provider: "google", id: "m-3" });
  expect(rigAfterRedo.data.referenceMentions).toEqual({ a: { type: "library", assetId: "other" }, b: { type: "node", nodeId: "mesh-b" } });
  expect(plugAfterRedo.data.inputs).toEqual({ pic: { type: "library", assetId: "x" }, other: [{ type: "node", nodeId: "mesh-b" }] });

  // Concurrent removal of a container must not resurrect untouched fields (or references to removed nodes).
  await edit([{ op: "update", id: "plug", data: { inputs: null } }]);
  await edit([{ op: "connect", from: "mesh-a", to: "plug", input: "one" }]);
  const secondInput = await edit([{ op: "connect", from: "mesh-b", to: "plug", input: "two" }]);
  await edit([{ op: "update", id: "plug", data: { inputs: null } }, { op: "remove", id: "mesh-a" }]);
  await edit((secondInput.data as { undo: unknown[] }).undo);
  expect((await board()).data.board!.nodes.find((node) => node.id === "plug")!.data).not.toHaveProperty("inputs");
});

test("canvas_import references large in-project files without hitting the 200 MB copy cap", async () => {
  const big = path.join(project, "assets/huge.bin");
  mkdirSync(path.dirname(big), { recursive: true });
  writeFileSync(big, "");
  truncateSync(big, 205 * 1024 * 1024);
  const imported = await client.run("canvas_import", { files: ["assets/huge.bin"] });
  expect(imported.text).toContain('(file "huge.bin")');
  const nodes = (await board()).data.board!.nodes;
  expect(nodes.some((node) => node.type === "file" && node.data.path === "assets/huge.bin")).toBe(true);
});
