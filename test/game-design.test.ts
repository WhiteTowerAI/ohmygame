import { canvasImagePresetPrompt } from "../src/shared/canvas-image-presets.js";
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/daemon/app.js";
import { CanvasStore, readCanvasDocument, removeCanvasAssetReferences } from "../src/daemon/canvas-workspace.js";
import { canvasViewStorage } from "../src/daemon/canvas-views.js";
import { inspectMediaJobs, pruneMediaJobs, readMediaJobs, writeMediaJob, type StoredJob } from "../src/daemon/media-jobs.js";
import { ProjectManager } from "../src/daemon/projects.js";
import { ProjectWrites } from "../src/daemon/project-writes.js";
import { ToolRunner } from "../src/daemon/tools.js";
import { createCanvasWatches } from "../src/daemon/canvas-watch.js";
import { checkCanvasWorkspace } from "../src/daemon/canvas-check.js";
import { projectToolMedia } from "../src/daemon/canvas-assets.js";
import { readProjectAssets } from "../src/daemon/project-assets.js";
import { CANCEL_GENERATION, createAgentTools } from "../src/daemon/agent-tools.js";
import { ImageGenerationError, type ImageGenerator } from "../src/daemon/openai-image.js";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createCanvasDocument, canvasDocumentPath, mergeCanvasDocumentContent, mergeCanvasLines } from "../src/shared/canvas-document.js";
import { createAssetGenerationNode } from "../src/shared/asset-canvas.js";
import { fitCanvasLayout, mergeCanvasDocument } from "../src/shared/canvas-workspace.js";
import { isCanvasDocument } from "../src/shared/canvas-document-schema.js";
import type { AssetCanvasNode, ProjectType, ToolRun, RunToolRequest } from "../src/shared/contracts.js";

const directories: string[] = [], stores: CanvasStore[] = [], apps: ReturnType<typeof createApp>[] = [];
afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.close()));
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});
/** A tool run that made one file, which the canvas then reads back and saves. */
function stubRun(tools: ToolRunner, run: Omit<ToolRun, "createdAt">, once = false) {
  vi.spyOn(tools, "file").mockResolvedValue({ bytes: Buffer.from("output"), mediaType: run.files[0]!.mediaType });
  const spy = vi.spyOn(tools, "runPrepared");
  return once ? spy.mockResolvedValueOnce({ createdAt: "now", ...run }) : spy.mockResolvedValue({ createdAt: "now", ...run });
}
/** Whether a board's nodes name an asset. */
async function boardNames(store: CanvasStore, projectId: string, boardId: string, assetId: string) {
  return JSON.stringify((await store.board(projectId, boardId)).board.nodes).includes(assetId);
}
async function temp() { const directory = await mkdtemp(path.join(tmpdir(), "ohmygame-design-")); directories.push(directory); return directory; }
const fakeGenerator: ImageGenerator = { generate: async () => ({ bytes: Buffer.from("image"), mediaType: "image/png" }) };
async function runtime(generator: ImageGenerator = fakeGenerator, projectType: ProjectType = "web-game", resolveInput?: ConstructorParameters<typeof ToolRunner>[5], audioGenerator?: ConstructorParameters<typeof ToolRunner>[6]) {
  const directory = await temp(), projects = new ProjectManager(directory);
  const tools = new ToolRunner(directory, generator, undefined, undefined, projectToolMedia(projects), resolveInput, audioGenerator);
  await Promise.all([projects.load(), tools.load()]);
  const project = await projects.create("Sky garden", projectType), store = new CanvasStore(projects, tools);
  stores.push(store);
  const workspace = await store.workspace(project.id), boardId = workspace.boards[0]!.id;
  const detail = await store.board(project.id, boardId), node = createAssetGenerationNode("image", { x: 96, y: 96 });
  if (node.type === "image") node.data.prompt = "A gardener";
  detail.board.nodes.push(node); detail.board.editorLayout.nodes[node.id] = node.position;
  await store.saveBoard(project.id, detail.board, detail.revision);
  // Media put on the canvas, as an upload or a file picked for it is.
  const assets = { add: async (name: string, bytes: Uint8Array) => ({ id: (await store.addAsset(project.id, name, { bytes })).id }) };
  return { directory, assets, projects, tools, project, store, boardId, node };
}
async function waitForJob(store: CanvasStore, projectId: string) {
  await expect.poll(async () => (await store.jobs(projectId))[0]?.status, { timeout: 5000 }).not.toBe("running");
  return (await store.jobs(projectId))[0]!;
}
describe("Markdown design workspace", () => {
  it("notifies both windows and follows atomic writes after replacing the canvas directory", async () => {
    const workspace = await temp(), folder = path.join(workspace, "canvas");
    const assets = path.join(workspace, "assets");
    const watch = createCanvasWatches(), first = vi.fn(), second = vi.fn();
    const closeFirst = watch(workspace, first), closeSecond = watch(workspace, second);
    try {
      const canvasScopes = ["workspace", "board", "jobs"];
      expect(first).toHaveBeenCalledWith(canvasScopes);
      expect(second).toHaveBeenCalledWith(canvasScopes);

      // The initial snapshot is synchronous. Wait for a native event before the one-shot canvas creation.
      await expect.poll(async () => {
        if (second.mock.calls.some(([scopes]) => scopes.length === 1 && scopes[0] === "workspace")) return true;
        await mkdir(assets);
        await rm(assets, { recursive: true });
        return false;
      }).toBe(true);
      first.mockClear();
      second.mockClear();

      await mkdir(folder);
      await expect.poll(() => first.mock.calls.flat(2)).toEqual(expect.arrayContaining(canvasScopes));
      await expect.poll(() => second.mock.calls.flat(2)).toEqual(expect.arrayContaining(canvasScopes));
      closeFirst();
      const received = first.mock.calls.length;
      second.mockClear();
      await rename(folder, path.join(workspace, "previous"));
      await mkdir(folder);
      await expect.poll(() => second.mock.calls.flat(2)).toEqual(expect.arrayContaining(canvasScopes));
      second.mockClear();
      await mkdir(path.join(folder, "boards"));
      await writeFile(path.join(folder, "board.tmp"), "{}");
      await rename(path.join(folder, "board.tmp"), path.join(folder, "boards", "current.json"));
      await mkdir(path.join(workspace, ".ohmygame/jobs"), { recursive: true });
      await expect.poll(() => second.mock.calls.flat(2)).toEqual(expect.arrayContaining(["jobs", "board"]));
      expect(first).toHaveBeenCalledTimes(received);
    } finally { closeFirst(); closeSecond(); }
  });

  it("refreshes the canvas when OhMyGame's media folder itself is renamed", async () => {
    const workspace = await temp(), media = path.join(workspace, ".ohmygame", "media");
    await mkdir(media, { recursive: true });
    const listener = vi.fn(), close = createCanvasWatches()(workspace, listener);
    try {
      // macOS can replay the folders' creation, which reattaches the watch; let that settle first.
      await new Promise((resolve) => setTimeout(resolve, 500));
      listener.mockClear();
      await rename(media, `${media}-old`);
      await expect.poll(() => listener.mock.calls.flat(2)).toContain("workspace");
    } finally { close(); }
  });

  it("logs Canvas preparation failures once and preserves the error when logging fails", async () => {
    const failure = new ImageGenerationError("Provider is disabled", 400);
    const resolve = vi.fn().mockRejectedValueOnce(failure).mockImplementation(async (_tool, input) => input);
    const { store, tools, project, boardId, node } = await runtime(fakeGenerator, "asset-canvas", resolve);
    const info = vi.fn(), warn = vi.fn(() => { throw new Error("Logger failed"); });
    tools.setLogger({ info, warn });
    await expect(store.generateNode(project.id, boardId, node.id)).rejects.toBe(failure);
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ projectId: project.id, toolId: "generate-image", error: failure.message }), "Generation failed");
    expect(info).not.toHaveBeenCalled();
    await store.generateNode(project.id, boardId, node.id);
    expect((await waitForJob(store, project.id)).status).toBe("succeeded");
    expect(info).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ projectId: project.id, toolId: "generate-image" }), "Generation succeeded");
    expect(warn).toHaveBeenCalledOnce();
  });
  it("persists node sizes in the board file and merges resizing with content edits", async () => {
    const { store, project, boardId } = await runtime();
    const detail = await store.board(project.id, boardId);
    const node: AssetCanvasNode = { id: "notes", type: "text", position: { x: 10, y: 20 }, width: 700, height: 500, data: { text: "Rules", instruction: "" } };
    detail.board.nodes.push(node); detail.board.editorLayout.nodes.notes = { ...node.position, width: node.width, height: node.height };
    const saved = await store.saveBoard(project.id, detail.board, detail.revision);
    expect(saved.board.nodes.find((node) => node.id === "notes")).toMatchObject({ width: 700, height: 500 });
    const file = JSON.parse(await readFile(path.join(project.workspacePath, `canvas/boards/${boardId}.json`), "utf8"));
    expect(file.nodes.find((node: AssetCanvasNode) => node.id === "notes")).toMatchObject({ position: { x: 10, y: 20 }, width: 700, height: 500 });
    const local = structuredClone(saved.board), remote = structuredClone(saved.board);
    local.nodes.at(-1)!.width = 900;
    if (remote.nodes.at(-1)!.type === "text") (remote.nodes.at(-1)!.data as { text: string }).text = "Edited elsewhere";
    const merged = mergeCanvasDocument(saved.board, local, remote)!;
    expect(merged.nodes.at(-1)).toMatchObject({ width: 900, data: { text: "Edited elsewhere" } });
    expect(merged.editorLayout.nodes.notes).toMatchObject({ width: 900, height: 500 });
    delete local.nodes.at(-1)!.width; delete local.nodes.at(-1)!.height;
    local.editorLayout.nodes.notes = node.position;
    const reset = await store.saveBoard(project.id, local, saved.revision);
    expect(reset.board.nodes.at(-1)).not.toHaveProperty("width");
    // A group an agent sized but didn't place keeps its size.
    const boardFile = path.join(project.workspacePath, `canvas/boards/${boardId}.json`), raw = JSON.parse(await readFile(boardFile, "utf8"));
    raw.nodes.push({ id: "area", type: "group", width: 400, height: 300, data: { name: "Area" } }); await writeFile(boardFile, JSON.stringify(raw));
    expect((await store.board(project.id, boardId)).board.editorLayout.nodes.area).toMatchObject({ x: expect.any(Number), y: expect.any(Number), width: 400, height: 300 });
  });

  it("shares canonical table files across boards and reports damaged files without breaking the canvas", async () => {
    const { store, project, boardId } = await runtime();
    const created = await store.createTable(project.id, "Items");
    const next = await store.changeBoards(project.id, { type: "create", name: "Balance" });
    for (const id of [boardId, next.boards.at(-1)!.id]) {
      const detail = await store.board(project.id, id);
      detail.board.nodes.push({ id: "items", type: "table", position: { x: 0, y: 0 }, data: { tableId: created.table.id } });
      detail.board.editorLayout.nodes.items = { x: 0, y: 0 };
      await store.saveBoard(project.id, detail.board, detail.revision);
    }
    const updated = structuredClone(created.table);
    updated.columns[1]!.type = "number"; updated.rows[0]!.cells[updated.columns[1]!.id] = 15;
    await store.saveTable(project.id, updated, created.revision);
    await expect(store.saveTable(project.id, created.table, created.revision)).rejects.toMatchObject({ statusCode: 409 });
    expect((await store.workspace(project.id)).tables?.[0]?.rows[0]?.cells).toEqual(updated.rows[0]!.cells);
    expect((await checkCanvasWorkspace(project.workspacePath)).ok).toBe(true);
    await store.changeBoards(project.id, { type: "delete", boardId: next.boards.at(-1)!.id });
    expect((await store.table(project.id, updated.id)).table).toEqual(updated);
    await writeFile(path.join(project.workspacePath, `canvas/tables/${updated.id}.json`), "broken");
    const workspace = await store.workspace(project.id);
    expect(workspace.tables).toEqual([]); expect(workspace.tableIssues?.[0]?.id).toBe(updated.id);
    expect((await store.board(project.id, boardId)).board.nodes.at(-1)?.type).toBe("table");
    expect((await checkCanvasWorkspace(project.workspacePath)).issues.some((issue) => issue.file.endsWith(`${updated.id}.json`))).toBe(true);
  });

  it("validates table routes, revisions, identities and unknown board references", async () => {
    const app = createApp({ dataDirectory: await temp() }); apps.push(app);
    const project = (await app.inject({ method: "POST", url: "/projects", payload: {} })).json(), base = `/projects/${project.id}/canvas`;
    const workspace = (await app.inject(`${base}/workspace`)).json();
    const poll = `${base}/workspace?knownRevision=${workspace.revision}`;
    expect((await app.inject(poll)).statusCode).toBe(204);
    const created = await app.inject({ method: "POST", url: `${base}/tables`, payload: { title: "Balance" } });
    expect(created.statusCode).toBe(201);
    const detail = created.json(), url = `${base}/tables/${detail.table.id}`;
    detail.table.columns[0].type = "number"; detail.table.rows[0].cells[detail.table.columns[0].id] = "wrong";
    expect((await app.inject({ method: "PUT", url, payload: detail })).statusCode).toBe(400);
    detail.table.rows[0].cells[detail.table.columns[0].id] = 42;
    expect((await app.inject({ method: "PUT", url, payload: detail })).statusCode).toBe(200);
    expect((await app.inject({ method: "PUT", url, payload: detail })).statusCode).toBe(409);
    expect((await app.inject({ method: "PUT", url: `${base}/tables/other`, payload: detail })).statusCode).toBe(400);
    const changed = await app.inject(poll);
    expect(changed.statusCode).toBe(200);
    const afterTable = changed.json().revision;
    const tablePath = path.join(project.workspacePath, "canvas", "tables", detail.table.id + ".json");
    await writeFile(tablePath, JSON.stringify({ ...detail.table, title: "External edit" }));
    expect((await app.inject(`${base}/workspace?knownRevision=${afterTable}`)).json().tables[0].title).toBe("External edit");
    const board = (await app.inject(`${base}/boards/${workspace.boards[0].id}`)).json();
    expect((await app.inject(`${base}/boards/${board.board.id}?knownRevision=${board.revision}`)).statusCode).toBe(204);
    board.board.nodes.push({ id: "missing", type: "table", position: { x: 0, y: 0 }, data: { tableId: "unknown" } }); board.board.editorLayout.nodes.missing = { x: 0, y: 0 };
    expect((await app.inject({ method: "PUT", url: `${base}/boards/${board.board.id}`, payload: board })).statusCode).toBe(404);
  });
  it("applies two clients' board operations and an edit of the file in turn, and streams the operations", async () => {
    const app = createApp({ dataDirectory: await temp() }); apps.push(app);
    const project = (await app.inject({ method: "POST", url: "/projects", payload: {} })).json(), base = `/projects/${project.id}/canvas`;
    const boardId = (await app.inject(`${base}/workspace`)).json().boards[0].id, url = `${base}/boards/${boardId}`;
    const streaming = new AbortController(), events: Array<{ from: string; revision: string; ops: unknown[]; batch?: string }> = [];
    const stream = await fetch(`${await app.listen({ host: "127.0.0.1", port: 0 })}${base}/events`, { signal: streaming.signal });
    void (async () => {
      let buffer = "";
      for await (const chunk of stream.body!) {
        buffer += new TextDecoder().decode(chunk);
        const blocks = buffer.split("\n\n");
        buffer = blocks.pop()!;
        for (const block of blocks) {
          const data = block.match(/^data: (.*)$/m)?.[1];
          // Scopes to read again come as lists; operations as they were applied.
          if (data && !data.startsWith("[")) events.push(JSON.parse(data));
        }
      }
    })().catch(() => undefined);
    try {
      const note = (id: string, x: number) => ({ id, type: "text", position: { x, y: 0 }, data: { text: id, instruction: "" } });
      const send = (ops: unknown[], batch?: string) => app.inject({ method: "POST", url: `${url}/ops`, payload: { ops, ...(batch ? { batch } : {}) } });
      const [first, second] = await Promise.all([send([{ op: "add-node", node: note("left", 0) }], "a1"), send([{ op: "add-node", node: note("right", 400) }], "b1")]);
      expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
      // Someone edits the file; the next operations build on it.
      const file = path.join(project.workspacePath, `canvas/boards/${boardId}.json`), raw = JSON.parse(await readFile(file, "utf8"));
      raw.nodes.push(note("outside", 800)); await writeFile(file, JSON.stringify(raw));
      const third = await send([{ op: "update-node", id: "outside", patch: { title: "Edited outside", data: { text: "Kept" } } }, { op: "update-node", id: "left", patch: { position: { y: 200 } } }], "a2");
      expect(third.statusCode).toBe(200);
      // An operation on a node another client removed fails without writing.
      expect((await send([{ op: "remove-node", id: "right" }], "b2")).statusCode).toBe(200);
      const stale = await send([{ op: "update-node", id: "right", patch: { title: "Late" } }]);
      expect([stale.statusCode, stale.json().error]).toEqual([409, "The board has no node right"]);
      expect((await send([{ op: "update-node", id: "left", patch: { width: 50 } }])).statusCode).toBe(400);
      expect((await send([{ op: "move", id: "left" }])).statusCode).toBe(400);
      const board = (await app.inject(url)).json();
      expect(board.board.nodes.map((node: AssetCanvasNode) => [node.id, node.position, node.title])).toEqual([["left", { x: 0, y: 200 }, undefined], ["outside", { x: 800, y: 0 }, "Edited outside"]]);
      expect(JSON.parse(await readFile(file, "utf8")).nodes.find((node: AssetCanvasNode) => node.id === "outside").data.text).toBe("Kept");
      // The stream has the four batches that applied, each from the revision the one before it, or the file edit, left.
      await expect.poll(() => events.length).toBe(4);
      expect(events.map((event) => event.batch).slice(2)).toEqual(["a2", "b2"]);
      expect(events[1]!.from).toBe(events[0]!.revision);
      expect(events[2]!.from).not.toBe(events[1]!.revision);
      expect(events[3]!.from).toBe(events[2]!.revision);
      expect(events[3]!.revision).toBe(board.revision);
      expect(third.json()).toEqual({ from: events[2]!.from, revision: events[2]!.revision });
      // The view is this computer's, kept apart from the board, and doesn't change its revision.
      expect((await app.inject({ method: "PUT", url: `${url}/view`, payload: { x: 12, y: -4, zoom: 0.5 } })).statusCode).toBe(204);
      expect((await app.inject(url)).json()).toMatchObject({ revision: board.revision, board: { editorLayout: { viewport: { x: 12, y: -4, zoom: 0.5 } } } });
      expect((await app.inject({ method: "PUT", url: `${base}/boards/missing/view`, payload: { x: 0, y: 0, zoom: 1 } })).statusCode).toBe(404);
      // Nothing on the board has run yet, so no node has versions.
      expect((await app.inject(`${url}/versions`)).json()).toEqual({});
    } finally { streaming.abort(); }
  });
  it("keeps imported files beside the project's media and reports file nodes whose file is gone", async () => {
    const app = createApp({ dataDirectory: await temp() }); apps.push(app);
    const project = (await app.inject({ method: "POST", url: "/projects", payload: {} })).json(), base = `/projects/${project.id}/canvas`;
    const workspace = (await app.inject(`${base}/workspace`)).json();
    const upload = (name: string, payload: Buffer) => app.inject({ method: "POST", url: `${base}/files?name=${encodeURIComponent(name)}`, headers: { "content-type": "application/octet-stream" }, payload });
    const first = await upload("Hero.psd", Buffer.from("8BPS"));
    expect(first.statusCode, first.body).toBe(201);
    expect(first.json()).toEqual({ path: ".ohmygame/media/files/Hero.psd" });
    expect((await upload("Hero.psd", Buffer.from("8BPS v2"))).json()).toEqual({ path: ".ohmygame/media/files/Hero-2.psd" });
    expect((await upload("empty.json", Buffer.alloc(0))).json()).toEqual({ path: ".ohmygame/media/files/empty.json" });
    expect(await readFile(path.join(project.workspacePath, ".ohmygame/media/files/Hero-2.psd"), "utf8")).toBe("8BPS v2");
    expect((await upload("..", Buffer.from("x"))).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/projects/missing/canvas/files?name=a.txt", headers: { "content-type": "application/octet-stream" }, payload: Buffer.from("x") })).statusCode).toBe(404);

    const board = (await app.inject(`${base}/boards/${workspace.boards[0].id}`)).json();
    board.board.nodes.push({ id: "hero", type: "file", position: { x: 0, y: 0 }, data: { path: ".ohmygame/media/files/Hero.psd" } }); board.board.editorLayout.nodes.hero = { x: 0, y: 0 };
    expect((await app.inject({ method: "PUT", url: `${base}/boards/${board.board.id}`, payload: board })).statusCode).toBe(200);
    expect((await checkCanvasWorkspace(project.workspacePath)).ok).toBe(true);
    const folder = (name: string) => app.inject({ method: "POST", url: `${base}/folders`, payload: { name } });
    expect((await folder("pack")).json()).toEqual({ path: ".ohmygame/media/files/pack" });
    expect((await folder("pack")).json()).toEqual({ path: ".ohmygame/media/files/pack-2" });
    const nested = (directory: string) => app.inject({ method: "POST", url: `${base}/files?name=skin.png&directory=${encodeURIComponent(directory)}`, headers: { "content-type": "application/octet-stream" }, payload: Buffer.from("png") });
    expect((await nested(".ohmygame/media/files/pack/textures/hero")).json()).toEqual({ path: ".ohmygame/media/files/pack/textures/hero/skin.png" });
    for (const directory of ["assets/files", ".ohmygame/media/imported", ".ohmygame/media", "src", ".ohmygame/media/files/../../../src", ".ohmygame/media/files/pack/", ".ohmygame/media/files/./pack"]) expect((await nested(directory)).statusCode, directory).toBe(400);
    expect((await folder("..")).statusCode).toBe(400);
    await rm(path.join(project.workspacePath, ".ohmygame/media/files/Hero.psd"));
    expect((await checkCanvasWorkspace(project.workspacePath)).issues).toContainEqual({ file: `canvas/boards/${board.board.id}.json`, message: "Node hero: file .ohmygame/media/files/Hero.psd: File not found" });
  });

  it("records contextual defaults in canvas history and preserves them through reloads", async () => {
    let defaultId = "project-image";
    const generate = vi.fn<ImageGenerator["generate"]>()
      .mockRejectedValueOnce(new ImageGenerationError("Temporary service failure", 502));
    const resolve = vi.fn(async (_tool: string, input: RunToolRequest, projectId?: string) => {
      if (!projectId) throw new Error("Project context missing");
      return { ...input, imageModel: "imageModel" in input && input.imageModel ? input.imageModel : { provider: projectId, id: defaultId } };
    });
    const { store, project, projects, tools, boardId, node } = await runtime({ generate }, "asset-canvas", resolve);
    const first = await store.generateNode(project.id, boardId, node.id);
    expect(first.model).toEqual({ provider: project.id, id: "project-image" });
    expect(await waitForJob(store, project.id)).toMatchObject({ status: "failed", error: "Temporary service failure" });
    expect(resolve).toHaveBeenCalledOnce();
    defaultId = "changed-image";
    const restored = new CanvasStore(projects, tools); stores.push(restored);
    expect((await restored.jobs(project.id))[0]).toMatchObject({ id: first.id, model: { provider: project.id, id: "project-image" } });
    expect(generate.mock.calls.map(([input]) => input.imageModel)).toEqual([{ provider: project.id, id: "project-image" }]);
    expect((await inspectMediaJobs(project.workspacePath))[0]!.model).toEqual({ provider: project.id, id: "project-image" });
    const saved = (await restored.board(project.id, boardId)).board.nodes[0]!;
    expect("model" in saved.data ? saved.data.model : undefined).toBeUndefined();
  });

  it("starts with one freely named empty board", async () => {
    const { store, projects } = await runtime();
    const other = await projects.create("New game");
    const workspace = await store.workspace(other.id);
    expect(workspace.boards).toHaveLength(1); expect(workspace.documents).toEqual([]);
    expect(workspace.boards[0]!.name).toBe("Untitled");
    expect((await store.board(other.id, workspace.boards[0]!.id)).board.nodes).toEqual([]);
  });
  it.each(["managed", "external"])("makes a %s agent's canvas with its first edit and preserves subsequent edits", async (location) => {
    const { store, projects, tools } = await runtime();
    const project = await projects.create("New game", "web-game", location === "external" ? await temp() : undefined);
    await writeFile(path.join(project.workspacePath, "README.md"), "Existing project notes");
    await expect(lstat(path.join(project.workspacePath, "canvas"))).rejects.toMatchObject({ code: "ENOENT" });
    const registered = createAgentTools(project, tools, projects, undefined, undefined, undefined, undefined, store);
    const edit = (id: string) => registered.find((tool) => tool.name === "canvas_edit")!.execute(id, { edits: [{ op: "add", type: "text", id, data: { text: id } }] }, undefined, undefined, {} as never);
    await edit("first");
    expect((await checkCanvasWorkspace(project.workspacePath)).ok).toBe(true);
    expect(await readFile(path.join(project.workspacePath, "canvas/schemas/board.schema.json"), "utf8")).toContain("documentId");

    const document = await store.createDocument(project.id, "Rules");
    await store.save(project.id, { ...document.document, markdown: "# Keep these rules" }, document.revision, document.document.id);
    const index = await readFile(path.join(project.workspacePath, "canvas/index.json"), "utf8");
    await writeFile(path.join(project.workspacePath, "canvas/AGENTS.md"), "Custom canvas instructions");
    await edit("second");
    expect(await readFile(path.join(project.workspacePath, "canvas/index.json"), "utf8")).toBe(index);
    expect((await store.read(project.id))!.document.markdown).toBe("# Keep these rules");
    expect(await readFile(path.join(project.workspacePath, "canvas/AGENTS.md"), "utf8")).toBe("Custom canvas instructions");
    expect(await readFile(path.join(project.workspacePath, "README.md"), "utf8")).toBe("Existing project notes");
  });
  it("explains the format from before canvas/ and opens a project that only has a design/ folder or canvas.json of its own", async () => {
    const { store, projects } = await runtime();
    const legacy = await projects.create("Legacy project");
    await mkdir(path.join(legacy.workspacePath, "design"));
    await writeFile(path.join(legacy.workspacePath, "design", "index.json"), "{}");
    await expect(store.workspace(legacy.id)).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining("before beta.2") });
    await expect(lstat(path.join(legacy.workspacePath, "canvas"))).rejects.toMatchObject({ code: "ENOENT" });
    const oldCanvas = await projects.create("Legacy Asset Canvas");
    await writeFile(path.join(oldCanvas.workspacePath, "canvas.json"), "Legacy canvas data");
    await mkdir(path.join(oldCanvas.workspacePath, "editor"));
    await writeFile(path.join(oldCanvas.workspacePath, "editor", "layout.json"), "{}");
    await expect(store.workspace(oldCanvas.id)).rejects.toMatchObject({ statusCode: 409 });
    expect(await readFile(path.join(oldCanvas.workspacePath, "canvas.json"), "utf8")).toBe("Legacy canvas data");
    const game = await projects.create("Game with its own design folder");
    await mkdir(path.join(game.workspacePath, "design"));
    await writeFile(path.join(game.workspacePath, "canvas.json"), "{}");
    await expect(store.workspace(game.id)).resolves.toBeDefined();
    expect(await readFile(path.join(game.workspacePath, "canvas.json"), "utf8")).toBe("{}");
  });
  it("preserves an incomplete canvas instead of reinitializing its assets", async () => {
    const { store, projects } = await runtime();
    const project = await projects.create("Incomplete canvas");
    const canvas = path.join(project.workspacePath, "canvas");
    await mkdir(canvas);
    const assets = JSON.stringify({ version: 1, assets: { reference: { name: "Reference", path: "assets/reference.png" } } });
    await writeFile(path.join(canvas, "assets.json"), assets);

    await expect(store.workspace(project.id)).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining("missing index.json") });
    expect(await readFile(path.join(canvas, "assets.json"), "utf8")).toBe(assets);
    await expect(lstat(path.join(canvas, "index.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("initializes a complete workspace when generation history is requested first", async () => {
    const { store, projects } = await runtime();
    const project = await projects.create("History before canvas");
    expect(await store.jobs(project.id)).toEqual([]);
    const workspace = await store.workspace(project.id);
    expect(workspace.boards).toHaveLength(1);
    expect((await store.board(project.id, workspace.boards[0]!.id)).board.nodes).toEqual([]);
  });
  it("keeps production references when managing Asset Canvas boards", async () => {
    const { store, project, boardId, assets } = await runtime(fakeGenerator, "asset-canvas");
    const doc = await store.createDocument(project.id, "Production reference");
    const updated = await store.save(project.id, { ...doc.document, markdown: "# Brief\n\n一只像素风格的角色。" }, doc.revision, doc.document.id);
    const asset = await assets.add("reference.png", Buffer.from("image"));
    const inserted = await store.insertAsset(project.id, doc.document.id, asset.id);
    expect(inserted.document.markdown).toContain(updated.document.markdown);
    expect(inserted.document.markdown).toContain("../../.ohmygame/media/imported/");
    const workspace = await store.workspace(project.id);
    expect(workspace.boards).toHaveLength(1);
    expect(workspace.mainDocumentId).toBeUndefined();
    expect(workspace.documents[0]?.main).toBe(false);
    expect(await store.read(project.id)).toBeUndefined();
    const file = path.join(project.workspacePath, canvasDocumentPath(doc.document.id));
    await writeFile(file, "# Updated production brief");
    expect((await store.read(project.id, doc.document.id))!.document.markdown).toBe("# Updated production brief");
    await expect(store.save(project.id, inserted.document, inserted.revision, doc.document.id)).rejects.toMatchObject({ statusCode: 409 });
    const created = await store.changeBoards(project.id, { type: "create", name: "Characters" });
    const secondId = created.boards[1]!.id;
    expect((await store.board(project.id, secondId)).board.nodes).toEqual([]);
    await store.changeBoards(project.id, { type: "rename", boardId, name: "Effects" });
    const reordered = await store.changeBoards(project.id, { type: "move", boardId: secondId, direction: -1 });
    expect(reordered.boards).toEqual([{ id: secondId, name: "Characters" }, { id: boardId, name: "Effects" }]);
    await store.changeBoards(project.id, { type: "delete", boardId: secondId });
    const remaining = await store.workspace(project.id);
    expect(remaining.boards).toEqual([{ id: boardId, name: "Effects" }]);
    expect(remaining.documents[0]?.id).toBe(doc.document.id);
    expect(remaining.assets.map((entry) => entry.id)).toContain(asset.id);
    await expect(store.changeBoards(project.id, { type: "delete", boardId })).rejects.toMatchObject({ statusCode: 409, message: "Keep at least one board" });
    await expect(store.setMainDocument(project.id, doc.document.id)).rejects.toMatchObject({ statusCode: 409 });
    expect((await checkCanvasWorkspace(project.workspacePath)).ok).toBe(true);
  });
  it("opens a saved preset with its linked text written into the prompt, and sends a linked character reference", async () => {
    const generate = vi.fn<ImageGenerator["generate"]>().mockResolvedValue({ bytes: Buffer.from("image"), mediaType: "image/png" });
    const { store, project, boardId, assets } = await runtime({ generate }, "asset-canvas");
    const lore = await store.createDocument(project.id, "Lore");
    await store.save(project.id, { ...lore.document, markdown: "Guards the old orchard" }, lore.revision, lore.document.id);
    // An earlier version expanded a preset around the text a node linked to when it generated.
    const file = path.join(project.workspacePath, `canvas/boards/${boardId}.json`);
    const params = { resolution: "1K", aspectRatio: "1:1" };
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), edges: [], nodes: [
      { id: "notes", type: "text", position: { x: 0, y: 0 }, data: { text: "An ancient tree spirit", instruction: "" } },
      { id: "doc", type: "document", position: { x: 0, y: 300 }, data: { documentId: lore.document.id } },
      { id: "guardian", type: "image", position: { x: 500, y: 0 }, data: { prompt: "forest guardian", presetId: "monster", promptSource: { type: "node", nodeId: "notes" }, params, images: [] } },
      { id: "keeper", type: "image", position: { x: 500, y: 300 }, data: { prompt: "", presetId: "monster", promptSource: { type: "node", nodeId: "doc" }, params, images: [] } },
    ] }));
    const prompts = [canvasImagePresetPrompt("monster", "An ancient tree spirit\n\nforest guardian"), canvasImagePresetPrompt("monster", "Guards the old orchard")];
    expect((await store.board(project.id, boardId)).board.nodes.slice(2).map((node) => node.data)).toEqual(prompts.map((prompt) => ({ prompt, params, images: [] })));
    expect((await checkCanvasWorkspace(project.workspacePath)).issues.map((issue) => issue.message)).toEqual(["guardian", "keeper"].map((id) =>
      `Node ${id}: saved with preset settings. It opens with them written into its prompt, which now also holds the text it linked to, and without promptSource; save it that way.`));
    // The prompt holds the document's text, so changing the document changes the board.
    const before = (await store.board(project.id, boardId)).revision;
    const saved = await store.read(project.id, lore.document.id);
    await store.save(project.id, { ...saved!.document, markdown: "Guards the new orchard" }, saved!.revision, lore.document.id);
    expect((await store.board(project.id, boardId)).revision).not.toBe(before);
    await store.generateNode(project.id, boardId, "guardian");
    await waitForJob(store, project.id);
    expect(generate.mock.calls[0]?.[0].prompt).toBe(prompts[0]);
    expect(generate.mock.calls[0]?.[0].prompt).toContain("MANDATORY ASSET TYPE: MONSTER");

    const reference = await assets.add("character.png", Buffer.from("image"));
    const actionBoard = await store.board(project.id, boardId);
    const source: AssetCanvasNode = { id: "character-source", type: "asset", position: { x: 0, y: 0 }, data: { assetId: reference.id, mediaType: "image" } };
    const action = createAssetGenerationNode("image", { x: 500, y: 0 });
    if (action.type !== "image") throw new Error("Expected image node");
    action.data.prompt = "Walking sprite sheet";
    action.data.images = [{ type: "node", nodeId: source.id }];
    actionBoard.board.nodes = [...actionBoard.board.nodes, source, action];
    actionBoard.board.editorLayout.nodes = { ...actionBoard.board.editorLayout.nodes, [source.id]: source.position, [action.id]: action.position };
    await store.saveBoard(project.id, actionBoard.board, actionBoard.revision);
    await store.generateNode(project.id, boardId, action.id);
    await waitForJob(store, project.id);
    expect(generate.mock.calls[1]?.[0].images).toEqual([{ mediaType: "image/png", data: Buffer.from("image").toString("base64") }]);
    expect((await readProjectAssets(project.workspacePath)).assets[reference.id]).toBeDefined();
  });
  it("moves a version 1 board's layout into its file and keeps the view on this computer", async () => {
    const { store, project, boardId } = await runtime(fakeGenerator, "asset-canvas");
    const canvas = path.join(project.workspacePath, "canvas"), boardFile = path.join(canvas, `boards/${boardId}.json`), layoutFile = path.join(canvas, `editor/${boardId}.json`);
    await writeFile(boardFile, JSON.stringify({ version: 1, id: boardId, viewport: { width: 1280, height: 720 }, edges: [],
      nodes: [{ id: "boat", type: "image", data: { prompt: "", resolution: "1K", aspectRatio: "1:1", images: [] } }, { id: "note", type: "text", data: { text: "", instruction: "" } }] }));
    await mkdir(path.dirname(layoutFile), { recursive: true });
    await writeFile(layoutFile, JSON.stringify({ version: 1, nodes: { boat: { x: 40, y: 50, width: 330, height: 320 } }, viewport: { x: 5, y: 6, zoom: 2 }, view: "canvas" }));
    // A board from before settings moved into `params` also says where they go.
    expect((await checkCanvasWorkspace(project.workspacePath)).issues).toEqual([
      { file: `canvas/boards/${boardId}.json`, message: "Node boat: settings saved at the top of data. They open in data.params; save them there." },
      { file: `canvas/boards/${boardId}.json`, message: expect.stringContaining("Node boat: image nodes size to their content") },
    ]);
    // The generated lines about layout files, layout and groups, top-level node settings and writing the files by hand are replaced or dropped; the project's own lines stay.
    const agents = path.join(canvas, "AGENTS.md");
    await writeFile(agents, "# Mine\nCanvas files are the source of truth in both Design and Asset Canvas. Use normal read, edit, and write tools to create and change boards, nodes, documents, and references.\n- Read README.md and schemas/ before changing a contract. Run canvas_check after editing.\n- editor/<board-id>.json stores positions, zoom, and width/height for text, document, table, and group nodes only; media and generation nodes size to their content. fitView requests a one-time fit when a remixed board is first opened; the editor clears it after saving the new viewport. New nodes are placed automatically; layout edits are only needed when the user asks to arrange the canvas.\n- Keep my rule.\n- Group nodes have data.name and a required width/height. A node may have parentId pointing at a group; its position is relative to that group. Parents must exist and cannot form cycles. Removing a group in the editor removes its descendants; ungrouping preserves them.\n- A model-3d node makes a GLB. data.operation is image (from data.images), text (from the prompt), retexture or remesh (of data.source, a model). targetPolycount, texture and pbr must fit the model; inspect_media_models with media 3d gives its range. An animate-3d node rigs data.source, a model-3d node or GLB asset, and bakes the moves in data.actionIds; they belong to the provider and rig version, and inspect_media_models with media animation lists them.\n");
    await store.workspace(project.id);
    expect(await readFile(agents, "utf8")).toMatch(/^# Mine\nThese files are the project's Design and Asset Canvas\. Read the canvas with canvas_read and change boards with canvas_edit[^\n]*\n- Keep my rule\.\n- A model-3d node makes a GLB\.[^\n]*Its data\.params targetPolycount[^\n]*\n$/);
    const { board } = await store.board(project.id, boardId);
    expect(board.nodes[0]).not.toHaveProperty("width");
    expect(board.editorLayout.nodes.boat).toEqual({ x: 40, y: 50 });
    expect(board.editorLayout.nodes.note).toEqual(expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }));
    expect(board.editorLayout.viewport).toEqual({ x: 5, y: 6, zoom: 2 }); expect(board.editorLayout).not.toHaveProperty("fitView");
    const file = JSON.parse(await readFile(boardFile, "utf8"));
    expect(file).toMatchObject({ version: 2, nodes: [{ id: "boat", type: "image", position: { x: 40, y: 50 }, data: { params: { resolution: "1K", aspectRatio: "1:1" } } }, { id: "note", position: board.editorLayout.nodes.note }] });
    expect(file.nodes[0]).not.toHaveProperty("width");
    await expect(readdir(path.dirname(layoutFile))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await checkCanvasWorkspace(project.workspacePath)).issues).toEqual([]);
    // A layout file left beside a version 2 board is no longer read.
    await mkdir(path.dirname(layoutFile)); await writeFile(layoutFile, "x".repeat(5 * 1024 * 1024));
    expect((await checkCanvasWorkspace(project.workspacePath)).issues).toEqual([{ file: `canvas/editor/${boardId}.json`, message: expect.stringContaining("No longer read") }]);
    const opened = await store.board(project.id, boardId);
    await store.saveBoard(project.id, opened.board, opened.revision);
    expect((await readFile(layoutFile)).byteLength).toBe(5 * 1024 * 1024);
  });
  it("keeps Markdown canonical and rejects stale saves after disk edits", async () => {
    const { store, project } = await runtime();
    const detail = await store.createDocument(project.id, "Rules");
    const updated = await store.save(project.id, { ...detail.document, markdown: "# Rules\n\nPlant seeds." }, detail.revision, detail.document.id);
    const file = path.join(project.workspacePath, canvasDocumentPath(detail.document.id));
    expect(await readFile(file, "utf8")).toBe(updated.document.markdown);
    await writeFile(file, "# Rules\n\nGrow plants.");
    expect((await readCanvasDocument(project.workspacePath))!.revision).not.toBe(updated.revision);
    await expect(store.save(project.id, { ...updated.document, title: "Stale" }, updated.revision, detail.document.id)).rejects.toMatchObject({ statusCode: 409 });
  });
  it("shares document references across boards and keeps documents when a board is deleted", async () => {
    const { store, project, boardId } = await runtime();
    const doc = await store.createDocument(project.id, "Rules");
    const index = await store.changeBoards(project.id, { type: "create", name: "Characters" });
    for (const entry of index.boards) {
      const detail = await store.board(project.id, entry.id);
      const node = { id: `doc-${entry.id}`, type: "document" as const, position: { x: 0, y: 0 }, data: { documentId: doc.document.id } };
      detail.board.nodes.push(node); detail.board.editorLayout.nodes[node.id] = node.position;
      await store.saveBoard(project.id, detail.board, detail.revision);
    }
    await store.changeBoards(project.id, { type: "delete", boardId });
    expect((await store.workspace(project.id)).documents[0]!.id).toBe(doc.document.id);
    await expect(store.changeBoards(project.id, { type: "delete", boardId: index.boards[1]!.id })).rejects.toMatchObject({ statusCode: 409 });
  });
  it("renames, reorders and selects the main document", async () => {
    const { store, project, boardId } = await runtime();
    const index = await store.changeBoards(project.id, { type: "create", name: "Art references" }), secondId = index.boards[1]!.id;
    await store.changeBoards(project.id, { type: "rename", boardId, name: "Mechanics" });
    expect((await store.changeBoards(project.id, { type: "move", boardId: secondId, direction: -1 })).boards.map((board) => board.name)).toEqual(["Art references", "Mechanics"]);
    await store.createDocument(project.id, "First");
    const second = await store.createDocument(project.id, "Second");
    await store.setMainDocument(project.id, second.document.id);
    expect((await store.read(project.id))!.document.id).toBe(second.document.id);
  });
  it("persists layout once and validates document references", async () => {
    const { store, project, boardId } = await runtime();
    const file = JSON.parse(await readFile(path.join(project.workspacePath, `canvas/boards/${boardId}.json`), "utf8"));
    expect(file.nodes[0].position).toEqual({ x: 96, y: 96 }); expect(file).not.toHaveProperty("editorLayout");
    await expect(readFile(path.join(project.workspacePath, `canvas/editor/${boardId}.json`))).rejects.toMatchObject({ code: "ENOENT" });
    const detail = await store.board(project.id, boardId);
    detail.board.nodes.push({ id: "missing", type: "document", position: { x: 0, y: 0 }, data: { documentId: "missing" } }); detail.board.editorLayout.nodes.missing = { x: 0, y: 0 };
    await expect(store.saveBoard(project.id, detail.board, detail.revision)).rejects.toMatchObject({ statusCode: 404 });
  });
  it("copies Library images into the project with Markdown-relative paths", async () => {
    const { store, project, assets } = await runtime();
    const doc = await store.createDocument(project.id, "Art"), asset = await assets.add("gardener.png", Buffer.from("image"));
    const inserted = await store.insertAsset(project.id, doc.document.id, asset.id);
    expect(inserted.document.markdown).toMatch(/!\[gardener\.png\]\(\.\.\/\.\.\/\.ohmygame\/media\/imported\//);
    const link = inserted.document.markdown.match(/\]\(([^)]+)\)/)![1]!;
    expect(await readFile(path.resolve(project.workspacePath, "canvas/documents", link), "utf8")).toBe("image");
  });
  it("removes a deleted image's embed when the file name has parentheses", async () => {
    const { store, project, assets, projects } = await runtime();
    const doc = await store.createDocument(project.id, "Art"), asset = await assets.add("hero (1).png", Buffer.from("image"));
    expect((await store.insertAsset(project.id, doc.document.id, asset.id)).document.markdown).toContain("/hero%20(1).png)");
    await projects.deleteWorkspaceEntry(project.id, (await store.workspace(project.id)).assets[0]!.path);
    expect((await store.read(project.id, doc.document.id))!.document.markdown).not.toContain("![");
  });
  it("reads direct semantic edits, fits new nodes and reports malformed fields without rewriting them", async () => {
    const { store, project, boardId, node } = await runtime();
    const filePath = path.join(project.workspacePath, `canvas/boards/${boardId}.json`);
    const content = JSON.parse(await readFile(filePath, "utf8"));
    content.nodes[0].title = "Main character";
    content.nodes[0].description = "Playable gardener sprite";
    content.nodes.push({ id: "rules", type: "text", title: "Rules", data: { text: "Plant seeds", instruction: "" } });
    const text = JSON.stringify(content); await writeFile(filePath, text);
    const detail = await store.board(project.id, boardId);
    expect(detail.board.nodes[0]).toMatchObject({ title: "Main character", description: "Playable gardener sprite", position: node.position });
    expect(detail.board.nodes[1]!.position.x).toBeGreaterThan(node.position.x);
    expect(await readFile(filePath, "utf8")).toBe(text);
    expect((await checkCanvasWorkspace(project.workspacePath)).ok).toBe(true);
    delete content.nodes[0].data.params.resolution;
    const invalid = JSON.stringify(content); await writeFile(filePath, invalid);
    const result = await checkCanvasWorkspace(project.workspacePath);
    expect(result).toMatchObject({ ok: false, issues: [{ file: `canvas/boards/${boardId}.json`, message: expect.stringContaining("/nodes/0") }] });
    expect(await readFile(filePath, "utf8")).toBe(invalid);
    await expect(store.board(project.id, boardId)).rejects.toThrow("resolution");
  });
  it.each(["web-game", "asset-canvas"] as const)("lets the %s agent validate and generate a named node from local media and linked Markdown", async (projectType) => {
    const generate = vi.fn(fakeGenerator.generate);
    const { store, project, boardId, node, tools, projects } = await runtime({ generate }, projectType);
    const doc = await store.createDocument(project.id, "Visual direction");
    await store.save(project.id, { ...doc.document, markdown: "A bright garden" }, doc.revision, doc.document.id);
    await mkdir(path.join(project.workspacePath, "assets"), { recursive: true });
    await writeFile(path.join(project.workspacePath, "assets/reference.png"), "local reference");
    await writeFile(path.join(project.workspacePath, ".ohmygame/assets.json"), JSON.stringify({ version: 2, assets: { gardener: { name: "Gardener reference", description: "Character direction", path: "assets/reference.png" } } }));
    const detail = await store.board(project.id, boardId), image = detail.board.nodes[0]!;
    if (image.type !== "image") throw new Error("Expected image node");
    image.title = "Gardener sprite"; image.data.prompt = "Pixel art";
    image.data.promptSource = { type: "node", nodeId: "direction" };
    image.data.images = [{ type: "library", assetId: "gardener" }];
    detail.board.nodes.push({ id: "direction", type: "document", position: { x: 0, y: 0 }, data: { documentId: doc.document.id } });
    detail.board.editorLayout.nodes.direction = { x: 0, y: 0 };
    await store.saveBoard(project.id, detail.board, detail.revision);
    expect(generate).not.toHaveBeenCalled();
    const registered = createAgentTools(project, tools, projects, undefined, undefined, undefined, undefined, store);
    const read = await registered.find((tool) => tool.name === "canvas_read")!.execute("read", {}, undefined, undefined, {} as never);
    expect((read.content[0] as { text: string }).text).not.toContain("Problems:");
    const result = await registered.find((tool) => tool.name === "generate_canvas_media")!.execute("generate", { boardId, nodeIds: [node.id] }, undefined, undefined, {} as never);
    expect(result.details).toMatchObject({ canvasGenerations: [{ status: "succeeded", context: { boardId, nodeId: node.id } }] });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0]![0]).toMatchObject({ prompt: expect.stringContaining("A bright garden"), images: [{ mediaType: "image/png", data: Buffer.from("local reference").toString("base64") }] });
    expect(generate.mock.calls[0]![0].prompt).toContain("Pixel art");
    const job = (await store.jobs(project.id))[0]!, assetId = job.run!.files[0]!.assetId!;
    const manifest = await readProjectAssets(project.workspacePath);
    expect(await readFile(path.join(project.workspacePath, manifest.assets[assetId]!.path), "utf8")).toBe("image");
    expect((await store.workspace(project.id)).assets.map((asset) => asset.id)).toContain("gardener");
    expect((await store.board(project.id, boardId)).board.nodes[0]).toMatchObject({ title: "Gardener sprite", data: { assetId } });
    await rm(path.join(project.workspacePath, "assets/reference.png"));
    const broken = await checkCanvasWorkspace(project.workspacePath);
    expect(broken.ok).toBe(false); expect(broken.issues[0]!.file).toContain("/assets/gardener");
  });
  it("leaves no job running when the generation history can't be saved", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const generate = vi.fn(async () => { await gate; return { bytes: Buffer.from("image"), mediaType: "image/png" as const }; });
    const { store, project, boardId, node } = await runtime({ generate }, "asset-canvas");
    const first = await store.generateNode(project.id, boardId, node.id);
    await expect.poll(() => generate.mock.calls.length).toBe(1);
    // A file in the folder's place makes every save fail, as a folder held open by another process does on Windows.
    const history = path.join(project.workspacePath, ".ohmygame/jobs");
    await rm(history, { recursive: true }); await writeFile(history, "");
    release();
    // The output reached the node, so the run succeeded even though the history didn't record it.
    // Windows tries a refused save again, so reading the history waits longer there.
    await expect.poll(async () => (await store.jobs(project.id)).find((job) => job.id === first.id)?.status, { timeout: 5_000 }).toBe("succeeded");
    expect((await store.board(project.id, boardId)).board.nodes.find((candidate) => candidate.id === node.id)).toMatchObject({ data: { assetId: expect.any(String) } });
    await expect(store.generateNode(project.id, boardId, node.id)).rejects.toThrow();
    expect((await store.jobs(project.id)).filter((job) => job.status === "running")).toEqual([]);
    expect(generate).toHaveBeenCalledTimes(1);
    await rm(history, { recursive: true });
    const again = await store.generateNode(project.id, boardId, node.id);
    expect(again.reused).toBeUndefined();
    await expect.poll(async () => (await store.jobs(project.id)).find((job) => job.id === again.id)?.status).toBe("succeeded");
    expect(generate).toHaveBeenCalledTimes(2);
  });
  it("lets the agent read the canvas in brief and change it with edits that apply together or not at all", async () => {
    const { store, project, boardId, tools, projects, node: gardener } = await runtime();
    const named = (name: string, of = project) => createAgentTools(of, tools, projects, undefined, undefined, undefined, undefined, store).find((tool) => tool.name === name)!;
    const edit = (edits: unknown[]) => named("canvas_edit").execute("edit", { edits }, undefined, undefined, {} as never);
    const read = async (input: object = {}, of = project) => ((await named("canvas_read", of).execute("read", input, undefined, undefined, {} as never)).content[0] as { text: string }).text;
    const board = async () => (await store.board(project.id, boardId)).board;
    await mkdir(path.join(project.workspacePath, "art"));
    await writeFile(path.join(project.workspacePath, "art/shield.png"), Buffer.from("image"));
    const made = await edit([
      { op: "add", type: "text", id: "brief", data: { text: "A knight in silver armour" } },
      { op: "add", type: "image", id: "knight", title: "Knight", data: { prompt: "Full body, front view", params: { aspectRatio: "3:4" } } },
      { op: "add", type: "asset", id: "shield", path: "art/shield.png" },
      { op: "connect", from: "brief", to: "knight" },
      { op: "connect", from: "shield", to: "knight" },
      { op: "group", ids: ["brief", "knight"], name: "Knight", id: "hero" },
    ]);
    expect(made.details).toEqual({ boardId, added: ["brief", "knight", "shield", "hero"] });
    let nodes = await board();
    const byId = (nodeId: string) => nodes.nodes.find((candidate) => candidate.id === nodeId)!;
    expect(byId("knight")).toMatchObject({ title: "Knight", parentId: "hero", data: { prompt: "Full body, front view", promptSource: { type: "node", nodeId: "brief" }, images: [{ type: "node", nodeId: "shield" }], params: { resolution: "1K", aspectRatio: "3:4" } } });
    expect(byId("shield").data).toMatchObject({ mediaType: "image", assetId: expect.any(String) });
    // The group holds its nodes where they were, and comes before them.
    const hero = byId("hero"), absolute = (nodeId: string) => ({ x: hero.position.x + byId(nodeId).position.x, y: hero.position.y + byId(nodeId).position.y });
    expect(nodes.nodes.findIndex((candidate) => candidate.id === "hero")).toBeLessThan(nodes.nodes.findIndex((candidate) => candidate.id === "brief"));
    const placed = absolute("knight");
    let text = await read();
    expect(text).toContain(`Board ${boardId} "`);
    expect(text).toContain(`- ${gardener.id} image: default model: A gardener`);
    expect(text).toContain('- knight image "Knight" in hero: default model: Full body, front view reads shield, brief');
    expect(text).toContain("- shield asset: image asset → art/shield.png");
    // A document node can bring its new document, written only with edits that apply.
    await expect(edit([{ op: "add", type: "document", title: "Lost", markdown: "Gone" }, { op: "connect", from: "knight", to: "missing" }])).rejects.toThrow("The board has no node missing");
    const noted = await edit([{ op: "add", type: "document", id: "lore", title: "Knight lore", markdown: "# Sir Ash\nSworn to the tower." }, { op: "connect", from: "lore", to: "knight" }]);
    expect(noted.details).toMatchObject({ added: ["lore"] });
    const lore = (await board()).nodes.find((candidate) => candidate.id === "lore")!, documentId = (lore.data as { documentId: string }).documentId;
    expect((await store.read(project.id, documentId))?.document).toMatchObject({ title: "Knight lore", markdown: "# Sir Ash\nSworn to the tower." });
    expect((await store.workspace(project.id)).documents.map((document) => document.title)).toEqual(["Knight lore"]);
    expect(await read()).toContain(`- lore document "Knight lore": document ${documentId} "Knight lore"`);
    await edit([{ op: "remove", id: "lore" }]);
    expect(await read({ nodeIds: ["knight", "gone"] })).toMatch(/- knight image[^\n]*\n {2}\{"id":"knight".*\nNot on this board: gone/);
    // A list that fails anywhere changes nothing, and says what to fix.
    const before = JSON.stringify(await board());
    await expect(edit([{ op: "add", type: "text", id: "note" }, { op: "connect", from: "note", to: "missing" }])).rejects.toThrow("No edit was applied: The board has no node missing. Fix that edit and send the whole list again.");
    await expect(edit([{ op: "add", type: "image", id: "bad", data: { params: { resolution: "8K" } } }])).rejects.toThrow(/No edit was applied: Node bad \/data\/params\/resolution/);
    await expect(edit([{ op: "connect", from: "knight", to: "brief" }, { op: "connect", from: "brief", to: "shield" }])).rejects.toThrow("A asset node can't read a text node");
    expect(JSON.stringify(await board())).toBe(before);
    // Removing a node drops what read it; removing a group keeps what it held where it was.
    await edit([{ op: "remove", id: "brief" }, { op: "remove", id: "hero" }, { op: "update", id: "knight", data: { prompt: "A knight", params: { aspectRatio: "1:1" } } }]);
    nodes = await board();
    expect(byId("knight")).toMatchObject({ position: placed, data: { prompt: "A knight", images: [{ type: "node", nodeId: "shield" }] } });
    expect(byId("knight")).not.toHaveProperty("parentId");
    expect(byId("knight").data).not.toHaveProperty("promptSource");
    expect(byId("knight").data).toMatchObject({ params: { resolution: "1K", aspectRatio: "1:1" } });
    await expect(edit([{ op: "update", id: "knight", data: { params: { aspectRatio: null } } }])).rejects.toThrow("No edit was applied: Node knight /data/params: must have required properties aspectRatio. Fix");
    expect(nodes.nodes.map((candidate) => candidate.id)).not.toContain("hero");
    // Without a canvas, reading says so instead of making one.
    const empty = await projects.create("Empty", "web-game");
    expect(await read({}, empty)).toContain("This project has no canvas yet");
    await expect(lstat(path.join(empty.workspacePath, "canvas"))).rejects.toThrow();
  });
  it("puts the agent's media on the canvas, connects its inputs and makes new versions of a node it names", async () => {
    let gate = Promise.resolve(), release!: () => void;
    const generate = vi.fn(async () => { await gate; return { bytes: Buffer.from("image"), mediaType: "image/png" as const }; });
    const { store, project, boardId, tools, projects } = await runtime({ generate });
    const named = (name: string) => createAgentTools(project, tools, projects, undefined, undefined, undefined, undefined, store).find((tool) => tool.name === name)!;
    type Made = { artifact: { path: string }; canvas: { boardId: string; nodeId: string; assetId: string } };
    const hero = (await named("generate_image").execute("hero", { prompt: "A hero", aspectRatio: "16:9", title: "Hero" }, undefined, undefined, {} as never));
    const placed = (hero.details as Made).canvas;
    expect(placed.boardId).toBe(boardId);
    expect(hero.content[0]).toMatchObject({ text: expect.stringContaining(`On the canvas: board ${boardId}, node ${placed.nodeId}, asset ${placed.assetId}.`) });
    const board = async () => (await store.board(project.id, boardId)).board;
    expect((await board()).nodes.find((node) => node.id === placed.nodeId)).toMatchObject({
      type: "image", title: "Hero", data: { prompt: "A hero", params: { aspectRatio: "16:9", resolution: "1K" }, images: [], assetId: placed.assetId },
    });
    // A file a node made is read through that node, so the board shows where the next one came from.
    const walk = await named("generate_image").execute("walk", { prompt: "The hero walking", imagePaths: [(hero.details as Made).artifact.path] }, undefined, undefined, {} as never);
    const walking = (await board()).nodes.find((node) => node.id === (walk.details as Made).canvas.nodeId)!;
    expect(walking.data).toMatchObject({ images: [{ type: "node", nodeId: placed.nodeId }] });
    expect(walking.id).not.toBe(placed.nodeId);
    // Naming the node makes a new version of it: settings left out stay, and both runs are its history.
    // Its own earlier output is read as a file, since a node can't take itself as input.
    const again = await named("generate_image").execute("again", { prompt: "A braver hero", nodeId: placed.nodeId, imagePaths: [(hero.details as Made).artifact.path] }, undefined, undefined, {} as never);
    expect((again.details as Made).canvas).toMatchObject({ nodeId: placed.nodeId, assetId: expect.not.stringMatching(placed.assetId) });
    expect((await board()).nodes.find((node) => node.id === placed.nodeId)).toMatchObject({
      title: "Hero", data: { prompt: "A braver hero", params: { aspectRatio: "16:9" }, images: [{ type: "library", assetId: placed.assetId }], assetId: (again.details as Made).canvas.assetId },
    });
    expect((await store.jobs(project.id)).filter((job) => job.context?.nodeId === placed.nodeId).map((job) => job.status)).toEqual(["succeeded", "succeeded"]);
    // A second call can't change a node while it generates.
    gate = new Promise<void>((resolve) => { release = resolve; });
    const slow = named("generate_image").execute("slow", { prompt: "A tired hero", nodeId: placed.nodeId }, undefined, undefined, {} as never);
    await expect.poll(() => generate.mock.calls.length).toBe(4);
    await expect(named("generate_image").execute("racing", { prompt: "A happy hero", nodeId: placed.nodeId }, undefined, undefined, {} as never)).rejects.toThrow("already generating");
    release();
    await slow;
    gate = Promise.resolve();
    await expect(named("remove_image_background").execute("cutout", { sourcePath: (hero.details as Made).artifact.path, model: { provider: "test", id: "cutout" }, nodeId: placed.nodeId }, undefined, undefined, {} as never))
      .rejects.toThrow("generates images; use generate_image");
    await expect(named("generate_video").execute("video", { prompt: "Run", nodeId: placed.nodeId }, undefined, undefined, {} as never)).rejects.toThrow("is a image node");
    expect(generate).toHaveBeenCalledTimes(4);

    // A project without a canvas gets one; a plugin's workspace keeps none and names no board.
    const fresh = await projects.create("Fresh");
    const freshTool = createAgentTools(fresh, tools, projects, undefined, undefined, undefined, undefined, store).find((tool) => tool.name === "generate_image")!;
    expect((await freshTool.execute("fresh", { prompt: "A tree" }, undefined, undefined, {} as never)).details).toMatchObject({ canvas: { nodeId: expect.any(String) } });
    expect((await store.workspace(fresh.id)).boards).toHaveLength(1);
    const plugin = await projects.create("Tiles", "plugin");
    const pluginTool = createAgentTools(plugin, tools, projects, undefined, undefined, undefined, undefined, store).find((tool) => tool.name === "generate_image")!;
    const icon = await pluginTool.execute("icon", { prompt: "An icon" }, undefined, undefined, {} as never);
    expect(icon.details).not.toHaveProperty("canvas");
    await expect(lstat(path.join(plugin.workspacePath, "canvas"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(pluginTool.execute("board", { prompt: "An icon", boardId }, undefined, undefined, {} as never)).rejects.toThrow("This project has no canvas");
  });
  it("starts a 3D node's new operation without the inputs of the last, and names a new node whose run failed", async () => {
    const { store, project, boardId, tools, projects, assets } = await runtime();
    const run = stubRun(tools, { id: "mesh", toolId: "image-to-3d", files: [{ name: "model.glb", mediaType: "model/gltf-binary" }] });
    const tool = createAgentTools(project, tools, projects, undefined, undefined, undefined, undefined, store).find((tool) => tool.name === "generate_3d_asset")!;
    const knight = (await tool.execute("text", { operation: "text", prompt: "A knight" }, undefined, undefined, {} as never)).details as { canvas: { nodeId: string } };
    const { id } = await assets.add("knight.png", Buffer.from("png"));
    // Made from a picture now: the text the node was made from would be refused with it.
    await tool.execute("pose", { nodeId: knight.canvas.nodeId, operation: "image", imagePath: (await readProjectAssets(project.workspacePath)).assets[id]!.path }, undefined, undefined, {} as never);
    const node = (await store.board(project.id, boardId)).board.nodes.find((candidate) => candidate.id === knight.canvas.nodeId)!;
    expect(node.data).toMatchObject({ operation: "image", images: [{ type: "library" }] });
    expect(node.data).not.toHaveProperty("prompt");
    expect(run.mock.calls.at(-1)![1]).not.toHaveProperty("prompt");
    // Back to text: the pictures stay with the image operation. A model passed with its description is stored by name.
    await tool.execute("squire", { nodeId: knight.canvas.nodeId, operation: "text", prompt: "A squire", model: { provider: "test", id: "mesh", name: "Mesh" } }, undefined, undefined, {} as never);
    expect((await store.board(project.id, boardId)).board.nodes.find((candidate) => candidate.id === knight.canvas.nodeId)!.data)
      .toMatchObject({ operation: "text", prompt: "A squire", images: [], model: { provider: "test", id: "mesh" } });
    expect(JSON.stringify((await store.board(project.id, boardId)).board)).not.toContain('"name":"Mesh"');
    run.mockRejectedValueOnce(new Error("Provider refused"));
    await expect(tool.execute("refused", { operation: "text", prompt: "A squire" }, undefined, undefined, {} as never))
      .rejects.toThrow(/^Provider refused\nThe node stays on the canvas: board [^,]+, node [^.]+\. Pass that nodeId/);
  });
  it("lets agent generation follow a running job and reuse output from unchanged settings", async () => {
    let release!: () => void;
    let gate = new Promise<void>((resolve) => { release = resolve; });
    const generate = vi.fn(async () => { await gate; return { bytes: Buffer.from("image"), mediaType: "image/png" as const }; });
    const { store, project, boardId, node, tools, projects } = await runtime({ generate }, "asset-canvas");
    const tool = createAgentTools(project, tools, projects, undefined, undefined, undefined, undefined, store).find((tool) => tool.name === "generate_canvas_media")!;
    const manual = await store.generateNode(project.id, boardId, node.id);
    await expect(store.generateNode(project.id, boardId, node.id)).rejects.toThrow("This node is already generating");
    // Stopping an agent that followed the user's run ends only its wait.
    const stopped = new AbortController();
    const abandoned = tool.execute("stopped", { boardId, nodeIds: [node.id] }, stopped.signal, undefined, {} as never);
    await expect.poll(() => generate.mock.calls.length).toBe(1);
    stopped.abort();
    await expect(abandoned).rejects.toThrow();
    expect((await store.jobs(project.id)).find((job) => job.id === manual.id)).toMatchObject({ status: "running" });
    // The manual run may finish only once this call has joined it: finishing saves its output to the node.
    const join = vi.spyOn(store, "generateNode");
    const followed = tool.execute("follow", { boardId, nodeIds: [node.id] }, undefined, undefined, {} as never);
    await expect.poll(() => join.mock.calls.length).toBe(1);
    expect(await join.mock.results[0]!.value).toMatchObject({ id: manual.id, reused: "running" });
    join.mockRestore();
    release();
    const first = await followed;
    expect(first.content[0]).toMatchObject({ text: expect.stringContaining("was already generating") });
    expect(first.details).toMatchObject({ canvasGenerations: [{ id: manual.id, status: "succeeded" }] });
    const reused = await tool.execute("reuse", { boardId, nodeIds: [node.id] }, undefined, undefined, {} as never);
    expect(reused.content[0]).toMatchObject({ text: expect.stringContaining("nothing new was generated") });
    expect(generate).toHaveBeenCalledTimes(1);
    const detail = await store.board(project.id, boardId), image = detail.board.nodes.find((candidate) => candidate.id === node.id)!;
    if (image.type !== "image") throw new Error("Expected image node");
    image.data.prompt = "A tired gardener";
    await store.saveBoard(project.id, detail.board, detail.revision);
    await tool.execute("changed", { boardId, nodeIds: [node.id] }, undefined, undefined, {} as never);
    expect(generate).toHaveBeenCalledTimes(2);
    await tool.execute("variation", { boardId, nodeIds: [node.id], regenerate: true }, undefined, undefined, {} as never);
    expect(generate).toHaveBeenCalledTimes(3);
    expect((await store.jobs(project.id))[0]).not.toHaveProperty("inputRevision");
    // Stopping the agent ends its wait too: a run it started may already be paid for, so it finishes on the canvas,
    // while a listed node waiting for that output never starts.
    gate = new Promise<void>((resolve) => { release = resolve; });
    const waiting = await store.board(project.id, boardId), after = createAssetGenerationNode("image", { x: 0, y: 0 });
    if (after.type !== "image") throw new Error("Expected image node");
    Object.assign(after, { id: "after" }); after.data.prompt = "Later"; after.data.images = [{ type: "node", nodeId: node.id }];
    waiting.board.nodes.push(after); waiting.board.editorLayout.nodes.after = after.position;
    await store.saveBoard(project.id, waiting.board, waiting.revision);
    const owned = new AbortController();
    const ownRun = tool.execute("owned", { boardId, nodeIds: [node.id, "after"], regenerate: true }, owned.signal, undefined, {} as never);
    await expect.poll(() => generate.mock.calls.length).toBe(4);
    owned.abort();
    await expect(ownRun).rejects.toThrow();
    const started = (await store.jobs(project.id)).find((job) => job.status === "running")!;
    expect(started.context).toMatchObject({ nodeId: node.id });
    release();
    await expect.poll(async () => (await store.jobs(project.id)).find((job) => job.id === started.id)?.status).toBe("succeeded");
    expect(generate).toHaveBeenCalledTimes(4);
    // Cancelling the call itself, as an external agent's cancel_job does, cancels the run it started.
    gate = new Promise<void>((resolve) => { release = resolve; });
    const cancelled = new AbortController();
    const cancelledRun = tool.execute("cancelled", { boardId, nodeIds: [node.id], regenerate: true }, cancelled.signal, undefined, {} as never);
    await expect.poll(() => generate.mock.calls.length).toBe(5);
    const running = (await store.jobs(project.id)).find((job) => job.status === "running")!;
    cancelled.abort(CANCEL_GENERATION);
    await expect(cancelledRun).rejects.toBeDefined();
    await expect.poll(async () => (await store.jobs(project.id)).find((job) => job.id === running.id)?.status).toBe("cancelled");
    release();
  });
  it("lets the agent generate several nodes at once, starting a node that uses another's output after it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const generate = vi.fn(async (input: { prompt: string }) => {
      if (input.prompt.includes("cracked")) throw new Error("Provider refused");
      await gate;
      return { bytes: Buffer.from("image"), mediaType: "image/png" as const };
    });
    const { store, project, boardId, node, tools, projects } = await runtime({ generate } as never, "asset-canvas");
    const detail = await store.board(project.id, boardId);
    const added = (id: string, prompt: string, images: { type: "node"; nodeId: string }[] = []) => {
      const created = createAssetGenerationNode("image", { x: 0, y: 0 });
      if (created.type !== "image") throw new Error("Expected image node");
      Object.assign(created, { id }); created.data.prompt = prompt; created.data.images = images;
      detail.board.nodes.push(created); detail.board.editorLayout.nodes[id] = created.position;
    };
    added("seed", "A seed");
    added("holding", "The gardener holding it", [{ type: "node", nodeId: node.id }]);
    added("cracked", "A cracked pot");
    added("planted", "Planted in the pot", [{ type: "node", nodeId: "cracked" }]);
    await store.saveBoard(project.id, detail.board, detail.revision);
    const tool = createAgentTools(project, tools, projects, undefined, undefined, undefined, undefined, store).find((tool) => tool.name === "generate_canvas_media")!;
    const batch = tool.execute("batch", { boardId, nodeIds: ["holding", node.id, "seed"] }, undefined, undefined, {} as never);
    // The two independent nodes run together; the one using the gardener's output waits for it.
    await expect.poll(() => generate.mock.calls.length).toBe(2);
    expect(generate.mock.calls.map(([input]) => input.prompt).sort()).toEqual(["A gardener", "A seed"]);
    release();
    const result = await batch;
    expect(generate).toHaveBeenCalledTimes(3);
    expect(generate.mock.calls[2]![0]).toMatchObject({ prompt: "The gardener holding it", images: [{ mediaType: "image/png" }] });
    expect(result.content[0]).toMatchObject({ text: expect.stringMatching(/node holding[\s\S]*node [\w-]+\.[\s\S]*node seed/) });
    expect((result.details as { canvasGenerations: unknown[] }).canvasGenerations).toHaveLength(3);
    // A failure is reported beside the nodes that worked, and skips the node using its output.
    const partial = await tool.execute("partial", { boardId, nodeIds: ["seed", "cracked", "planted"] }, undefined, undefined, {} as never);
    expect(partial.content[0]).toMatchObject({ text: expect.stringContaining("Node cracked failed: Provider refused") });
    expect(partial.content[0]).toMatchObject({ text: expect.stringContaining("Node planted failed: Not generated, because node cracked, whose output it uses, failed") });
    await expect(tool.execute("failed", { boardId, nodeIds: ["cracked"] }, undefined, undefined, {} as never)).rejects.toThrow("Provider refused");
    // Only the inputs a generation uses order it: a prompt's text node and a name a video keeps for a removed reference don't.
    const kept = await store.board(project.id, boardId), video = createAssetGenerationNode("video", { x: 0, y: 0 });
    if (video.type !== "video") throw new Error("Expected video node");
    Object.assign(video, { id: "clip" }); video.data.prompt = "Walk"; video.data.referenceMentions = { Image1: { type: "node", nodeId: "cracked" } };
    kept.board.nodes.push(video, { id: "note", type: "text", position: { x: 0, y: 0 }, data: { text: "Warm light", instruction: "" } });
    kept.board.editorLayout.nodes.clip = video.position; kept.board.editorLayout.nodes.note = { x: 0, y: 0 };
    const seedNode = kept.board.nodes.find((candidate) => candidate.id === "seed")!;
    if (seedNode.type !== "image") throw new Error("Expected image node");
    seedNode.data.promptSource = { type: "node", nodeId: "note" };
    await store.saveBoard(project.id, kept.board, kept.revision);
    const unordered = await tool.execute("unordered", { boardId, nodeIds: ["note", "cracked", "seed", "clip"], regenerate: true }, undefined, undefined, {} as never);
    expect(unordered.content[0]).toMatchObject({ text: expect.stringContaining("Generated media for node seed.") });
    expect(unordered.content[0]).not.toMatchObject({ text: expect.stringContaining("Not generated, because") });
    // Nodes that use each other's output cannot be ordered.
    const looped = await store.board(project.id, boardId), seed = looped.board.nodes.find((candidate) => candidate.id === "seed")!;
    if (seed.type !== "image") throw new Error("Expected image node");
    seed.data.images = [{ type: "node", nodeId: "holding" }];
    const holding = looped.board.nodes.find((candidate) => candidate.id === "holding")!;
    if (holding.type !== "image") throw new Error("Expected image node");
    holding.data.images = [{ type: "node", nodeId: "seed" }];
    await store.saveBoard(project.id, looped.board, looped.revision);
    await expect(tool.execute("loop", { boardId, nodeIds: ["seed", "holding"] }, undefined, undefined, {} as never)).rejects.toThrow("use each other's output");
  });
  it("sends a video's references to the tool as the project files they are", async () => {
    const { store, project, boardId, tools } = await runtime();
    await mkdir(path.join(project.workspacePath, "assets"), { recursive: true });
    await writeFile(path.join(project.workspacePath, "assets/reference.png"), "first");
    await writeFile(path.join(project.workspacePath, ".ohmygame/assets.json"), JSON.stringify({ version: 2, assets: { localImage: { name: "Local reference", path: "assets/reference.png" } } }));
    const detail = await store.board(project.id, boardId), video = createAssetGenerationNode("video", { x: 560, y: 0 });
    if (video.type !== "video") throw new Error("Expected video node");
    video.data.prompt = "Walk"; video.data.references = [{ type: "library", assetId: "localImage" }];
    detail.board.nodes.push(video); detail.board.editorLayout.nodes[video.id] = video.position;
    await store.saveBoard(project.id, detail.board, detail.revision);
    const run = stubRun(tools, { id: "video-run", toolId: "generate-video", files: [{ name: "output.mp4", mediaType: "video/mp4" }] }, true);
    await store.generateNode(project.id, boardId, video.id);
    expect((await waitForJob(store, project.id)).status).toBe("succeeded");
    expect(run.mock.calls.map((call) => call[1])).toEqual([expect.objectContaining({ references: [{ type: "image", path: "assets/reference.png" }] })]);
    expect((await checkCanvasWorkspace(project.workspacePath)).ok).toBe(true);
  });
  it("rejects media mismatches and missing documents with file diagnostics", async () => {
    const { store, project, boardId, assets } = await runtime();
    const doc = await store.createDocument(project.id, "Rules"), model = await assets.add("reference.glb", Buffer.from("model"));
    const detail = await store.board(project.id, boardId);
    if (detail.board.nodes[0]!.type === "image") detail.board.nodes[0]!.data.images = [{ type: "library", assetId: model.id }];
    await store.saveBoard(project.id, detail.board, detail.revision);
    await rm(path.join(project.workspacePath, canvasDocumentPath(doc.document.id)));
    const result = await checkCanvasWorkspace(project.workspacePath);
    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([
      { file: canvasDocumentPath(doc.document.id), message: expect.any(String) },
      { file: `canvas/boards/${boardId}.json`, message: expect.stringContaining("unsupported media type") },
    ]));
  });
  it("keeps a missing asset registered without blocking workspace loading or unrelated board saves", async () => {
    const { store, project, boardId } = await runtime();
    const manifest = JSON.stringify({ version: 2, assets: { missing: { name: "Deleted image", path: "assets/deleted.png" } } });
    await writeFile(path.join(project.workspacePath, ".ohmygame/assets.json"), manifest);
    const workspace = await store.workspace(project.id);
    expect(workspace.assets).toEqual([]);
    expect(workspace.unavailableAssets).toEqual([{ id: "missing", name: "Deleted image", path: "assets/deleted.png", status: "missing", message: "File not found" }]);
    const board = await store.board(project.id, boardId);
    board.board.nodes[0]!.title = "Still editable";
    await expect(store.saveBoard(project.id, board.board, board.revision)).resolves.toMatchObject({ board: { nodes: [expect.objectContaining({ title: "Still editable" })] } });
    expect(await readFile(path.join(project.workspacePath, ".ohmygame/assets.json"), "utf8")).toBe(manifest);
    // Only a missing file a board uses is a problem with the canvas.
    expect((await checkCanvasWorkspace(project.workspacePath)).ok).toBe(true);
    const saved = await store.board(project.id, boardId);
    if (saved.board.nodes[0]!.type === "image") saved.board.nodes[0]!.data.images = [{ type: "library", assetId: "missing" }];
    await store.saveBoard(project.id, saved.board, saved.revision);
    expect((await checkCanvasWorkspace(project.workspacePath)).issues).toContainEqual(expect.objectContaining({ message: expect.stringContaining("File not found") }));
    await mkdir(path.join(project.workspacePath, "assets"), { recursive: true });
    await writeFile(path.join(project.workspacePath, "assets/deleted.png"), "restored");
    const restored = await store.workspace(project.id);
    expect(restored.unavailableAssets).toEqual([]);
    expect(restored.assets).toContainEqual(expect.objectContaining({ id: "missing" }));
  });

  it("allows deleting the last node after its file has been removed externally", async () => {
    const { store, project, boardId } = await runtime();
    await mkdir(path.join(project.workspacePath, "assets"), { recursive: true });
    const file = path.join(project.workspacePath, "assets/reference.png");
    await writeFile(file, "reference");
    await writeFile(path.join(project.workspacePath, ".ohmygame/assets.json"), JSON.stringify({ version: 2, assets: { image: { name: "Reference", path: "assets/reference.png" } } }));
    let board = await store.board(project.id, boardId);
    board.board.nodes.push({ id: "reference", type: "asset", position: { x: 0, y: 0 }, data: { assetId: "image", mediaType: "image" } });
    board.board.editorLayout.nodes.reference = { x: 0, y: 0 };
    await store.saveBoard(project.id, board.board, board.revision);
    await rm(file);
    board = await store.board(project.id, boardId);
    await store.saveBoard(project.id, board.board, board.revision);
    board = await store.board(project.id, boardId);
    board.board.nodes = []; board.board.editorLayout.nodes = {};
    await store.saveBoard(project.id, board.board, board.revision);
    expect((await store.board(project.id, boardId)).board.nodes).toEqual([]);
    expect((await store.workspace(project.id)).unavailableAssets).toHaveLength(1);
  });

  it("preserves existing unregistered references but rejects introducing unknown assets", async () => {
    const { store, project, boardId } = await runtime();
    const file = path.join(project.workspacePath, `canvas/boards/${boardId}.json`);
    const content = JSON.parse(await readFile(file, "utf8"));
    content.nodes[0].data.assetId = "unregistered";
    await writeFile(file, JSON.stringify(content));
    let board = await store.board(project.id, boardId);
    board.board.nodes[0]!.title = "Keep missing output";
    await store.saveBoard(project.id, board.board, board.revision);
    board = await store.board(project.id, boardId);
    if (board.board.nodes[0]!.type === "image") board.board.nodes[0]!.data.images = [{ type: "library", assetId: "new-unknown" }];
    await expect(store.saveBoard(project.id, board.board, board.revision)).rejects.toThrow("new-unknown is not recorded in .ohmygame/assets.json");
  });

  it("loads healthy documents and assets when one document file is missing", async () => {
    const { store, project, boardId } = await runtime();
    const missing = await store.createDocument(project.id, "Missing"), healthy = await store.createDocument(project.id, "Healthy");
    await rm(path.join(project.workspacePath, canvasDocumentPath(missing.document.id)));
    const workspace = await store.workspace(project.id);
    expect(workspace.documents.map((document) => document.id)).toEqual([healthy.document.id]);
    expect(workspace.documentIssues).toEqual([expect.objectContaining({ id: missing.document.id, title: "Missing", source: canvasDocumentPath(missing.document.id) })]);
    const board = await store.board(project.id, boardId);
    await store.saveBoard(project.id, board.board, board.revision);
    await writeFile(path.join(project.workspacePath, canvasDocumentPath(missing.document.id)), "Restored document");
    expect((await store.workspace(project.id)).documentIssues).toEqual([]);
  });

  it("inserts a healthy image without validating unrelated missing assets", async () => {
    const { store, project } = await runtime();
    const document = await store.createDocument(project.id, "References");
    await mkdir(path.join(project.workspacePath, "assets"), { recursive: true });
    await writeFile(path.join(project.workspacePath, "assets/healthy.png"), "healthy");
    await writeFile(path.join(project.workspacePath, ".ohmygame/assets.json"), JSON.stringify({ version: 2, assets: {
      healthy: { name: "Healthy", path: "assets/healthy.png" }, missing: { name: "Missing", path: "assets/missing.png" },
    } }));
    expect((await store.insertAsset(project.id, document.document.id, "healthy")).document.markdown).toContain("../../assets/healthy.png");
    await expect(store.insertAsset(project.id, document.document.id, "missing")).rejects.toThrow("File not found");
  });

  it("generates video without requiring unrelated missing assets", async () => {
    const { store, project, boardId, tools } = await runtime();
    await writeFile(path.join(project.workspacePath, ".ohmygame/assets.json"), JSON.stringify({ version: 2, assets: { missing: { name: "Missing", path: "assets/missing.png" } } }));
    const board = await store.board(project.id, boardId), video = createAssetGenerationNode("video", { x: 560, y: 0 });
    if (video.type !== "video") throw new Error("Expected video node");
    video.data.prompt = "A garden";
    board.board.nodes.push(video); board.board.editorLayout.nodes[video.id] = video.position;
    await store.saveBoard(project.id, board.board, board.revision);
    stubRun(tools, { id: "video-run", toolId: "generate-video", files: [{ name: "output.mp4", mediaType: "video/mp4" }] });
    await store.generateNode(project.id, boardId, video.id);
    expect((await waitForJob(store, project.id)).status).toBe("succeeded");
  });
  it("allows named IDs without inheriting object properties and rejects escaping asset paths", async () => {
    const { store, project, boardId } = await runtime();
    const layout = fitCanvasLayout([{ id: "constructor" }, { id: "__proto__" }], { version: 1, nodes: {}, viewport: { x: 0, y: 0, zoom: 1 }, view: "canvas" });
    expect(layout.nodes.constructor).toMatchObject({ x: expect.any(Number), y: expect.any(Number) });
    expect(layout.nodes.__proto__).toMatchObject({ x: expect.any(Number), y: expect.any(Number) });
    const detail = await store.board(project.id, boardId);
    if (detail.board.nodes[0]!.type === "image") detail.board.nodes[0]!.data.images = [{ type: "library", assetId: "constructor" }];
    await expect(store.saveBoard(project.id, detail.board, detail.revision)).rejects.toThrow("Asset constructor is not recorded in .ohmygame/assets.json");
    await writeFile(path.join(project.workspacePath, ".ohmygame/assets.json"), JSON.stringify({ version: 2, assets: { invalid: { name: "Outside", path: "../outside.png" } } }));
    const result = await checkCanvasWorkspace(project.workspacePath);
    expect(result.ok).toBe(false); expect(result.issues[0]!.message).toContain("/assets/invalid/path");
  });
  it("rejects malformed files and symlinks without overwriting them", async () => {
    const { store, project } = await runtime();
    const doc = await store.createDocument(project.id, "Rules"), file = path.join(project.workspacePath, canvasDocumentPath(doc.document.id));
    const outside = path.join(await temp(), "outside.md"); await writeFile(outside, "Keep me"); await rm(file); await symlink(outside, file);
    await expect(store.read(project.id)).rejects.toThrow("symbolic links"); expect(await readFile(outside, "utf8")).toBe("Keep me");
    await writeFile(path.join(project.workspacePath, "canvas/index.json"), "{}");
    await expect(store.workspace(project.id)).rejects.toThrow("canvas/index.json");
  });
  it("preserves prompt and position changes while finishing on an inactive board", async () => {
    let finish!: (value: Awaited<ReturnType<ImageGenerator["generate"]>>) => void;
    const { store, project, boardId, node } = await runtime({ generate: async () => new Promise((resolve) => { finish = resolve; }) });
    await store.start(project.id, boardId, node.id, "generate-image", { prompt: "Original prompt" });
    await expect.poll(() => Boolean(finish)).toBe(true);
    await store.changeBoards(project.id, { type: "create", name: "Other board" });
    const edited = await store.board(project.id, boardId), image = edited.board.nodes.find((candidate) => candidate.type === "image")!;
    image.data.prompt = "New prompt"; image.position = { x: 480, y: 192 }; edited.board.editorLayout.nodes[image.id] = image.position;
    await store.saveBoard(project.id, edited.board, edited.revision);
    finish({ bytes: Buffer.from("image"), mediaType: "image/png" });
    const job = await waitForJob(store, project.id), saved = (await store.board(project.id, boardId)).board.nodes[0]!;
    expect(job.status).toBe("succeeded"); expect(saved).toMatchObject({ position: image.position, data: { prompt: "New prompt", assetId: job.run!.files[0]!.assetId } });
    expect((await readProjectAssets(project.workspacePath)).assets[job.run!.files[0]!.assetId!]).toBeDefined();
  });
  it("lets a checkpoint wait for a finished run's save, not for the run", async () => {
    let finish!: (value: Awaited<ReturnType<ImageGenerator["generate"]>>) => void;
    const { store: editor, projects, tools, project, boardId, node } = await runtime({ generate: async () => new Promise((resolve) => { finish = resolve; }) });
    const writes = new ProjectWrites(), store = new CanvasStore(projects, tools, undefined, {}, writes); stores.push(store);
    await store.start(project.id, boardId, node.id, "generate-image", { prompt: "Garden" }); await expect.poll(() => Boolean(finish)).toBe(true);
    // The provider is still working, and a snapshot goes ahead anyway.
    await expect(writes.snapshot(project.id, async () => "taken")).resolves.toBe("taken");
    let release!: () => void;
    const snapshot = writes.snapshot(project.id, () => new Promise<void>((resolve) => { release = resolve; }));
    await expect.poll(() => Boolean(release)).toBe(true);
    finish({ bytes: Buffer.from("image"), mediaType: "image/png" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The output waits for the snapshot that is reading the files.
    expect((await editor.board(project.id, boardId)).board.nodes[0]!.data).not.toHaveProperty("assetId");
    release(); await snapshot;
    const job = await waitForJob(store, project.id);
    expect(job.status).toBe("succeeded");
    expect((await editor.board(project.id, boardId)).board.nodes[0]!.data).toMatchObject({ assetId: job.run!.files[0]!.assetId });
  });
  it("drops a finished run's save that waits for a project being removed", async () => {
    let finish!: (value: Awaited<ReturnType<ImageGenerator["generate"]>>) => void;
    const { projects, tools, project, boardId, node } = await runtime({ generate: async () => new Promise((resolve) => { finish = resolve; }) });
    const writes = new ProjectWrites(), store = new CanvasStore(projects, tools, undefined, {}, writes); stores.push(store);
    await store.start(project.id, boardId, node.id, "generate-image", { prompt: "Garden" }); await expect.poll(() => Boolean(finish)).toBe(true);
    // Removal holds the workspace, cancels the project's runs and waits for them.
    await writes.exclusive(project.id, async () => {
      finish({ bytes: Buffer.from("image"), mediaType: "image/png" });
      await new Promise((resolve) => setTimeout(resolve, 50));
      await store.cancelProject(project.id); await store.waitForProject(project.id);
    });
    expect(store.isProjectBusy(project.id)).toBe(false);
  });
  it.each(["node", "board"] as const)("keeps output and history when its %s is removed", async (remove) => {
    let finish!: (value: Awaited<ReturnType<ImageGenerator["generate"]>>) => void;
    const { store, project, boardId, node } = await runtime({ generate: async () => new Promise((resolve) => { finish = resolve; }) });
    await store.start(project.id, boardId, node.id, "generate-image", { prompt: "Garden" }); await expect.poll(() => Boolean(finish)).toBe(true);
    if (remove === "board") { await store.changeBoards(project.id, { type: "create", name: "Other" }); await store.changeBoards(project.id, { type: "delete", boardId }); }
    else { const board = await store.board(project.id, boardId); board.board.nodes = []; board.board.editorLayout.nodes = {}; await store.saveBoard(project.id, board.board, board.revision); }
    finish({ bytes: Buffer.from("image"), mediaType: "image/png" });
    const job = await waitForJob(store, project.id); expect(job.status).toBe("succeeded"); expect((await readProjectAssets(project.workspacePath)).assets[job.run!.files[0]!.assetId!]).toBeDefined();
  });
  it("rejects duplicate generation and supports cancellation and generating again", async () => {
    let calls = 0;
    const { store, project, boardId, node } = await runtime({ generate: async (_input, signal) => {
      if (calls++) return { bytes: Buffer.from("image"), mediaType: "image/png" };
      return new Promise((_resolve, reject) => signal!.addEventListener("abort", () => reject(new DOMException("Cancelled", "AbortError")), { once: true }));
    } });
    const job = await store.start(project.id, boardId, node.id, "generate-image", { prompt: "Garden" });
    await expect.poll(() => calls).toBe(1);
    await expect(store.start(project.id, boardId, node.id, "generate-image", { prompt: "Garden" })).rejects.toMatchObject({ statusCode: 409 });
    expect((await store.cancel(project.id, job.id)).status).toBe("cancelled");
    await vi.waitFor(() => expect(calls).toBe(1));
    await store.start(project.id, boardId, node.id, "generate-image", { prompt: "Garden" }); expect((await waitForJob(store, project.id)).status).toBe("succeeded");
  });
  it("lists each node's versions, oldest first, with the agent's runs marked", async () => {
    const { store, project, boardId, node } = await runtime({ generate: async () => ({ bytes: Buffer.from(`image ${Math.random()}`), mediaType: "image/png" }) });
    await store.start(project.id, boardId, node.id, "generate-image", { prompt: "Garden" });
    const first = await waitForJob(store, project.id);
    await store.start(project.id, boardId, node.id, "generate-image", { prompt: "Garden at night" }, { by: "agent" });
    const second = await waitForJob(store, project.id);
    expect([first.by, second.by]).toEqual([undefined, "agent"]);
    const versions = await store.versions(project.id, boardId);
    expect(versions).toEqual({ [node.id]: [
      { jobId: first.id, assetId: first.run!.files[0]!.assetId, createdAt: first.createdAt },
      { jobId: second.id, assetId: second.run!.files[0]!.assetId, createdAt: second.createdAt, by: "agent" },
    ] });
    expect(first.run!.files[0]!.assetId).not.toBe(second.run!.files[0]!.assetId);
    expect(await store.versions(project.id, "another-board")).toEqual({});
  });
  it("restores interrupted jobs as cancelled without another paid call", async () => {
    let started = false;
    const { store, project, boardId, node } = await runtime({ generate: async (_input, signal) => {
      started = true;
      return new Promise((_resolve, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }));
    } });
    await writeFile(path.join(project.workspacePath, "canvas/jobs.json"), JSON.stringify([{ id: "interrupted", toolId: "generate-image", context: { projectId: project.id, boardId, nodeId: node.id }, status: "running", createdAt: "now", input: { prompt: "Garden" } }]));
    const before = await readFile(path.join(project.workspacePath, "canvas/jobs.json"), "utf8");
    // Inspecting history changes nothing.
    expect((await inspectMediaJobs(project.workspacePath))[0]).toMatchObject({ status: "running", input: { prompt: "Garden" } });
    expect(await readFile(path.join(project.workspacePath, "canvas/jobs.json"), "utf8")).toBe(before);
    expect((await store.jobs(project.id))[0]).toMatchObject({ status: "cancelled", error: expect.stringContaining("interrupted") });
    // The history moves into one file per job, without the input earlier versions kept for a retry the canvas no longer offers.
    await expect(readFile(path.join(project.workspacePath, "canvas/jobs.json"))).rejects.toMatchObject({ code: "ENOENT" });
    const moved = JSON.parse(await readFile(path.join(project.workspacePath, ".ohmygame/jobs/interrupted.json"), "utf8"));
    expect(moved).toMatchObject({ status: "cancelled" });
    expect(moved).not.toHaveProperty("input");
    // Quitting stops a running job the same way, and points to generating again rather than a retry.
    await store.start(project.id, boardId, node.id, "generate-image", { prompt: "Garden" }); await expect.poll(() => started).toBe(true);
    await store.close();
    expect((await inspectMediaJobs(project.workspacePath))[0]).toMatchObject({ status: "cancelled", error: "Generation interrupted. Generate again to start a new request." });
  });
  it("keeps one file per job, leaving files it can't read and only trimming unsuccessful jobs", async () => {
    const workspace = await temp(), folder = path.join(workspace, ".ohmygame/jobs");
    const job = (id: string, status: StoredJob["status"], minute: number): StoredJob => ({ id, toolId: "generate-image", status, title: id, createdAt: new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString(), context: { projectId: "p", boardId: "b", nodeId: id } });
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "kept.json"), JSON.stringify({ ...job("kept", "succeeded", 0), title: "Already moved" }));
    await writeFile(path.join(folder, "future.json"), "{ \"version\": 3");
    const canvasHistoryFolder = path.join(workspace, "canvas");
    await mkdir(canvasHistoryFolder);
    // A job already in the folder isn't replaced by the older file's copy, even one this version can't read.
    await writeFile(path.join(canvasHistoryFolder, "jobs.json"), JSON.stringify([job("kept", "succeeded", 0), job("old", "failed", 1), job("future", "failed", 2)]));
    await expect(inspectMediaJobs(workspace)).rejects.toThrow("future.json can't be read");
    expect((await readMediaJobs(workspace)).map((stored) => [stored.id, stored.title])).toEqual([["old", "old"], ["kept", "Already moved"]]);
    expect(await readFile(path.join(folder, "future.json"), "utf8")).toBe("{ \"version\": 3");
    const failed = Array.from({ length: 85 }, (_, index) => job(`failed-${index}`, index % 2 ? "failed" : "cancelled", 100 - index));
    for (const stored of failed) await writeMediaJob(workspace, stored);
    const left = await pruneMediaJobs(workspace, await readMediaJobs(workspace));
    expect(left.filter((stored) => stored.status !== "succeeded")).toHaveLength(80);
    expect(left.some((stored) => stored.id === "kept")).toBe(true);
    expect((await readdir(folder)).filter((name) => name.startsWith("failed-") || name === "old.json")).toHaveLength(80);
    await rm(folder, { recursive: true });
    await symlink(await temp(), folder, process.platform === "win32" ? "junction" : "dir");
    await expect(writeMediaJob(workspace, job("new", "running", 200))).rejects.toThrow("must be a folder");
  });
  it("keeps generation history usable in a duplicated project", async () => {
    const { store, projects, project, boardId, node } = await runtime();
    await store.generateNode(project.id, boardId, node.id);
    const original = await waitForJob(store, project.id); expect(original.status).toBe("succeeded");
    const copy = await projects.duplicate(project.id);
    expect(await store.jobs(copy.id)).toEqual([{ ...original, context: { ...original.context, projectId: copy.id } }]);
    await store.generateNode(copy.id, boardId, node.id);
    expect((await waitForJob(store, copy.id)).status).toBe("succeeded");
    expect(await store.jobs(copy.id)).toHaveLength(2); expect(await store.jobs(project.id)).toEqual([original]);
  });
  it("restores a generation that was running during duplication as cancelled in the copy", async () => {
    let calls = 0;
    const { store, projects, project, boardId, node } = await runtime({ generate: async (_input, signal) => {
      if (calls++) return { bytes: Buffer.from("image"), mediaType: "image/png" };
      return new Promise((_resolve, reject) => signal!.addEventListener("abort", () => reject(new DOMException("Cancelled", "AbortError")), { once: true }));
    } });
    const job = await store.start(project.id, boardId, node.id, "generate-image", { prompt: "Garden" });
    await expect.poll(() => calls).toBe(1);
    const copy = await projects.duplicate(project.id);
    expect((await store.jobs(copy.id))[0]).toMatchObject({ id: job.id, status: "cancelled", error: expect.stringContaining("interrupted"), context: { projectId: copy.id } });
    // The copy shares the job ID; cancelling there must leave the original running.
    expect((await store.cancel(copy.id, job.id)).status).toBe("cancelled");
    expect((await store.jobs(project.id))[0]!.status).toBe("running"); expect(calls).toBe(1);
    await store.start(copy.id, boardId, node.id, "generate-image", { prompt: "Garden" }); expect((await waitForJob(store, copy.id)).status).toBe("succeeded");
    expect((await store.jobs(project.id))[0]!.status).toBe("running");
  });
  it.each(["generate-video", "image-to-3d", "animate-3d"] as const)("stores %s output in the matching node", async (toolId) => {
    const { store, project, boardId, tools } = await runtime(), board = await store.board(project.id, boardId);
    const node: AssetCanvasNode = toolId === "animate-3d"
      ? { id: "animation", type: "animate-3d", position: { x: 0, y: 0 }, data: { params: { heightMeters: 1.7 }, actionIds: [] } }
      : createAssetGenerationNode(toolId === "generate-video" ? "video" : "model-3d", { x: 0, y: 0 });
    board.board.nodes.push(node); board.board.editorLayout.nodes[node.id] = node.position; await store.saveBoard(project.id, board.board, board.revision);
    stubRun(tools, { id: "run", toolId, files: [{ name: toolId === "generate-video" ? "output.mp4" : "model.glb", mediaType: toolId === "generate-video" ? "video/mp4" : "model/gltf-binary" }] });
    await store.start(project.id, boardId, node.id, toolId, {} as RunToolRequest);
    expect((await waitForJob(store, project.id)).status).toBe("succeeded"); expect((await store.board(project.id, boardId)).board.nodes.find((candidate) => candidate.id === node.id)!.data).toHaveProperty("assetId", expect.any(String));
  });
  it("generates audio from the saved node and linked text, then stores its audio output", async () => {
    const model = { provider: "volcengine-tts", id: "seed-tts-2.0" } as const;
    const generate = vi.fn().mockResolvedValue({ bytes: Buffer.from("audio"), mediaType: "audio/mpeg" as const, model });
    const { store, project, boardId } = await runtime(fakeGenerator, "asset-canvas", undefined, {
      catalog: () => ({ models: [], providers: [] }),
      generate,
    });
    const detail = await store.board(project.id, boardId);
    detail.board.nodes.push(
      { id: "script", type: "text", position: { x: 0, y: 0 }, data: { text: "欢迎来到雾港。", instruction: "" } },
      { id: "narration", type: "audio", position: { x: 320, y: 0 }, data: {
        prompt: "请留意潮汐。", promptSource: { type: "node", nodeId: "script" }, model,
        params: { voiceId: "zh_female_vv_uranus_bigtts", speed: 25 },
      } },
    );
    detail.board.editorLayout.nodes.script = { x: 0, y: 0 };
    detail.board.editorLayout.nodes.narration = { x: 320, y: 0 };
    await store.saveBoard(project.id, detail.board, detail.revision);

    await store.generateNode(project.id, boardId, "narration");
    expect((await waitForJob(store, project.id)).status).toBe("succeeded");
    expect(generate).toHaveBeenCalledWith({
      prompt: "欢迎来到雾港。\n\n请留意潮汐。",
      model,
      voiceId: "zh_female_vv_uranus_bigtts",
      speed: 25,
    }, expect.any(AbortSignal), expect.objectContaining({ begin: expect.any(Function) }));
    const saved = (await store.board(project.id, boardId)).board.nodes.find((node) => node.id === "narration");
    expect(saved?.type).toBe("audio");
    expect(saved?.data).toHaveProperty("assetId", expect.any(String));
  });
  it("sends an audio node's length, loop and instrumental settings", async () => {
    const generate = vi.fn().mockImplementation(async (input) => ({
      bytes: Buffer.from("audio"), mediaType: "audio/mpeg" as const, model: input.model ?? { provider: "audio-lab", id: "audio" },
    }));
    const { store, project, boardId } = await runtime(fakeGenerator, "asset-canvas", undefined, {
      catalog: () => ({ models: [], providers: [] }),
      generate,
    });
    const detail = await store.board(project.id, boardId);
    detail.board.nodes.push(
      { id: "brief", type: "text", position: { x: 0, y: 0 }, data: { text: "Rainy harbor", instruction: "" } },
      { id: "rain", type: "audio", position: { x: 320, y: 0 }, data: {
        kind: "sound-effect", prompt: "close perspective", promptSource: { type: "node", nodeId: "brief" }, params: { durationSeconds: 10, loop: true },
      } },
      { id: "theme", type: "audio", position: { x: 320, y: 240 }, data: {
        kind: "music", prompt: "warm strings", params: { instrumental: false, durationSeconds: 60 },
      } },
    );
    detail.board.editorLayout.nodes.brief = { x: 0, y: 0 };
    detail.board.editorLayout.nodes.rain = { x: 320, y: 0 };
    detail.board.editorLayout.nodes.theme = { x: 320, y: 240 };
    await store.saveBoard(project.id, detail.board, detail.revision);

    await store.generateNode(project.id, boardId, "rain");
    expect((await waitForJob(store, project.id)).status).toBe("succeeded");
    await store.generateNode(project.id, boardId, "theme");
    expect((await waitForJob(store, project.id)).status).toBe("succeeded");
    expect(generate).toHaveBeenNthCalledWith(1, {
      kind: "sound-effect", prompt: "Rainy harbor\n\nclose perspective", durationSeconds: 10, loop: true,
    }, expect.any(AbortSignal), expect.objectContaining({ begin: expect.any(Function) }));
    expect(generate).toHaveBeenNthCalledWith(2, {
      kind: "music", prompt: "warm strings", instrumental: false, durationSeconds: 60,
    }, expect.any(AbortSignal), expect.objectContaining({ begin: expect.any(Function) }));
    const saved = (await store.board(project.id, boardId)).board.nodes;
    expect(saved.find((node) => node.id === "rain")?.data).toHaveProperty("assetId", expect.any(String));
    expect(saved.find((node) => node.id === "theme")?.data).toHaveProperty("assetId", expect.any(String));
  });
  it("generates animation from a connected 3D node and validates its actual media type", async () => {
    const { store, project, boardId, tools, assets } = await runtime(), board = await store.board(project.id, boardId);
    const model = createAssetGenerationNode("model-3d", { x: 0, y: 0 });
    const source = await assets.add("character.glb", Buffer.from("model"));
    model.data.assetId = source.id;
    const animation: AssetCanvasNode = { id: "animation", type: "animate-3d", position: { x: 400, y: 0 }, data: { source: { type: "node", nodeId: model.id }, params: { heightMeters: 1.7 }, actionIds: [0] } };
    board.board.nodes.push(model, animation);
    for (const node of [model, animation]) board.board.editorLayout.nodes[node.id] = node.position;
    await store.saveBoard(project.id, board.board, board.revision);
    expect((await checkCanvasWorkspace(project.workspacePath)).ok).toBe(true);
    const run = stubRun(tools, { id: "animation-run", toolId: "animate-3d", files: [{ name: "model.glb", mediaType: "model/gltf-binary" }] });
    await store.generateNode(project.id, boardId, animation.id);
    expect((await waitForJob(store, project.id)).status).toBe("succeeded");
    expect(run).toHaveBeenCalledWith("animate-3d", expect.objectContaining({ path: (await readProjectAssets(project.workspacePath)).assets[source.id]!.path, actionIds: [0], heightMeters: 1.7 }), expect.any(AbortSignal), { recoveryId: expect.any(String), projectId: project.id });
    const manifest = await readProjectAssets(project.workspacePath);
    await writeFile(path.join(project.workspacePath, ".ohmygame/media/wrong.png"), "image");
    manifest.assets[source.id]!.path = ".ohmygame/media/wrong.png";
    await writeFile(path.join(project.workspacePath, ".ohmygame/assets.json"), JSON.stringify(manifest));
    const issues = (await checkCanvasWorkspace(project.workspacePath)).issues;
    expect(issues.some((issue) => issue.message.includes(`Node animation: reference ${source.id}`))).toBe(true);
  });
  it("converts saved WebP references to PNG for 3D generation without modifying the asset", async () => {
    const { store, project, boardId, tools, assets } = await runtime(), board = await store.board(project.id, boardId);
    const bytes = Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA", "base64");
    const reference = await assets.add("reference.webp", bytes), model = createAssetGenerationNode("model-3d", { x: 0, y: 0 });
    if (model.type !== "model-3d") throw new Error("Expected 3D model node");
    model.data.images = [{ type: "library", assetId: reference.id }];
    board.board.nodes.push(model); board.board.editorLayout.nodes[model.id] = model.position;
    await store.saveBoard(project.id, board.board, board.revision);
    expect((await checkCanvasWorkspace(project.workspacePath)).ok).toBe(true);
    const run = stubRun(tools, { id: "3d-run", toolId: "image-to-3d", files: [{ name: "model.glb", mediaType: "model/gltf-binary" }] });
    await store.generateNode(project.id, boardId, model.id);
    expect((await waitForJob(store, project.id)).status).toBe("succeeded");
    const input = run.mock.calls[0]![1];
    if (!("images" in input)) throw new Error("Expected image references");
    expect(run.mock.calls[0]![0]).toBe("image-to-3d");
    expect(input.images![0]!.mediaType).toBe("image/png");
    expect(Buffer.from(input.images![0]!.data, "base64").subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    const manifest = await readProjectAssets(project.workspacePath);
    expect(await readFile(path.join(project.workspacePath, manifest.assets[reference.id]!.path))).toEqual(bytes);
  });
  it("rejects an undecodable WebP before starting a provider job", async () => {
    const { store, project, boardId, tools, assets } = await runtime(), board = await store.board(project.id, boardId);
    const reference = await assets.add("broken.webp", Buffer.from("broken")), model = createAssetGenerationNode("model-3d", { x: 0, y: 0 });
    if (model.type !== "model-3d") throw new Error("Expected 3D model node");
    model.data.images = [{ type: "library", assetId: reference.id }];
    board.board.nodes.push(model); board.board.editorLayout.nodes[model.id] = model.position;
    await store.saveBoard(project.id, board.board, board.revision);
    const run = vi.spyOn(tools, "runPrepared");
    await expect(store.generateNode(project.id, boardId, model.id)).rejects.toThrow("Could not convert the WebP");
    expect(run).not.toHaveBeenCalled();
    expect(await store.jobs(project.id)).toEqual([]);
  });
  it("clears board references to a removed asset", async () => {
    const { store, project, boardId, node, assets } = await runtime(), asset = await assets.add("garden.png", Buffer.from("image")), board = await store.board(project.id, boardId);
    const image = board.board.nodes[0]!; if (image.type === "image") { image.data.assetId = asset.id; image.data.images = [{ type: "library", assetId: asset.id }]; }
    await store.saveBoard(project.id, board.board, board.revision); expect(await boardNames(store, project.id, boardId, asset.id)).toBe(true);
    await removeCanvasAssetReferences(project.workspacePath, canvasViewStorage(project), asset.id); expect(await boardNames(store, project.id, boardId, asset.id)).toBe(false);
    expect((await store.board(project.id, boardId)).board.nodes[0]!.id).toBe(node.id);
    // A version 1 board that the removal rewrites before it is opened keeps its layout and view.
    const other = await assets.add("pond.png", Buffer.from("image")), file = path.join(project.workspacePath, `canvas/boards/${boardId}.json`), layoutFile = path.join(project.workspacePath, `canvas/editor/${boardId}.json`);
    const legacy = JSON.parse(await readFile(file, "utf8"));
    legacy.version = 1; legacy.nodes = legacy.nodes.map(({ position: _position, ...rest }: AssetCanvasNode) => rest); legacy.nodes[0].data.assetId = other.id;
    await writeFile(file, JSON.stringify(legacy)); await mkdir(path.dirname(layoutFile), { recursive: true });
    await writeFile(layoutFile, JSON.stringify({ version: 1, nodes: { [node.id]: { x: 40, y: 50 } }, viewport: { x: 5, y: 6, zoom: 2 }, view: "canvas" }));
    await removeCanvasAssetReferences(project.workspacePath, canvasViewStorage(project), other.id);
    const written = JSON.parse(await readFile(file, "utf8")).nodes[0];
    expect(written.position).toEqual({ x: 40, y: 50 }); expect(written.data).not.toHaveProperty("assetId");
    expect((await store.board(project.id, boardId)).board.editorLayout.viewport).toEqual({ x: 5, y: 6, zoom: 2 });
  });
  it("protects and clears an animation's Library model reference", async () => {
    const { store, project, boardId, assets } = await runtime(), asset = await assets.add("character.glb", Buffer.from("model")), board = await store.board(project.id, boardId);
    board.board.nodes.push({ id: "animation", type: "animate-3d", position: { x: 0, y: 0 }, data: { source: { type: "library", assetId: asset.id }, params: { heightMeters: 1.7 }, actionIds: [] } });
    board.board.editorLayout.nodes.animation = { x: 0, y: 0 };
    await store.saveBoard(project.id, board.board, board.revision);
    expect(await boardNames(store, project.id, boardId, asset.id)).toBe(true);
    await removeCanvasAssetReferences(project.workspacePath, canvasViewStorage(project), asset.id);
    expect(await boardNames(store, project.id, boardId, asset.id)).toBe(false);
    expect((await store.board(project.id, boardId)).board.nodes.find((node) => node.id === "animation")!.data).not.toHaveProperty("source");
  });
  it("validates API documents and generates from saved node settings and linked Markdown", async () => {
    const generate = vi.fn(fakeGenerator.generate);
    const app = createApp({ dataDirectory: await temp(), imageGenerator: { generate } }); apps.push(app);
    const project = (await app.inject({ method: "POST", url: "/projects", payload: {} })).json(), base = `/projects/${project.id}/canvas`;
    await expect(lstat(path.join(project.workspacePath, "canvas"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await app.inject({ method: "POST", url: base, payload: { template: "game" } })).statusCode).toBe(404);
    const workspace = (await app.inject(`${base}/workspace`)).json(), boardId = workspace.boards[0].id;
    expect((await app.inject(`${base}/boards/${boardId}`)).json().board.nodes).toEqual([]);
    expect((await app.inject({ method: "POST", url: `${base}/documents`, payload: { title: 42 } })).statusCode).toBe(400);
    const doc = (await app.inject({ method: "POST", url: `${base}/documents`, payload: { title: "Rules" } })).json();
    expect(doc.document).toMatchObject({ title: "Rules", markdown: "" });
    expect((await app.inject({ method: "PUT", url: `${base}?documentId=${doc.document.id}`, payload: { ...doc, document: { ...doc.document, markdown: "Changed" } } })).statusCode).toBe(200);
    const detail = (await app.inject(`${base}/boards/${boardId}`)).json(), node = createAssetGenerationNode("image", { x: 0, y: 0 }); detail.board.nodes.push(node); detail.board.editorLayout.nodes[node.id] = node.position;
    if (node.type !== "image") throw new Error("Expected image node");
    node.data.prompt = "Garden"; node.data.params = { resolution: "2K", aspectRatio: "16:9" };
    node.data.promptSource = { type: "node", nodeId: "brief" };
    detail.board.nodes.push({ id: "brief", type: "document", position: { x: 600, y: 0 }, data: { documentId: doc.document.id } });
    detail.board.editorLayout.nodes.brief = { x: 600, y: 0 };
    expect((await app.inject({ method: "PUT", url: `${base}/boards/${boardId}`, payload: detail })).statusCode).toBe(200);
    const job = await app.inject({ method: "POST", url: `${base}/boards/${boardId}/nodes/${node.id}/generate` }); expect(job.statusCode).toBe(202);
    await expect.poll(async () => (await app.inject(`${base}/jobs`)).json()[0]?.status).toBe("succeeded");
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0]![0]).toMatchObject({ prompt: "Changed\n\nGarden", resolution: "2K", aspectRatio: "16:9" });
  });
  it("serves generation history and generates in a duplicated project", async () => {
    const app = createApp({ dataDirectory: await temp(), imageGenerator: fakeGenerator }); apps.push(app);
    const project = (await app.inject({ method: "POST", url: "/projects", payload: { type: "asset-canvas" } })).json(), base = `/projects/${project.id}/canvas`;
    const workspace = (await app.inject(`${base}/workspace`)).json(), boardId = workspace.boards[0].id;
    const detail = (await app.inject(`${base}/boards/${boardId}`)).json(), node = createAssetGenerationNode("image", { x: 0, y: 0 });
    if (node.type !== "image") throw new Error("Expected image node");
    node.data.prompt = "Garden";
    detail.board.nodes.push(node); detail.board.editorLayout.nodes[node.id] = node.position;
    expect((await app.inject({ method: "PUT", url: `${base}/boards/${boardId}`, payload: detail })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: `${base}/boards/${boardId}/nodes/${node.id}/generate` })).statusCode).toBe(202);
    await expect.poll(async () => (await app.inject(`${base}/jobs`)).json()[0]?.status).toBe("succeeded");

    const copy = (await app.inject({ method: "POST", url: `/projects/${project.id}/duplicate` })).json(), copyBase = `/projects/${copy.id}/canvas`;
    const history = await app.inject(`${copyBase}/jobs`);
    expect(history.statusCode).toBe(200);
    expect(history.json()).toMatchObject([{ status: "succeeded", context: { projectId: copy.id, boardId, nodeId: node.id } }]);
    expect((await app.inject({ method: "POST", url: `${copyBase}/boards/${boardId}/nodes/${node.id}/generate` })).statusCode).toBe(202);
    await expect.poll(async () => (await app.inject(`${copyBase}/jobs`)).json()[0]?.status).toBe("succeeded");
  });
  it("cancels and finishes canvas generation when the application closes", async () => {
    let started!: () => void;
    const generating = new Promise<void>((resolve) => { started = resolve; });
    const generate = vi.fn<ImageGenerator["generate"]>((_input, signal) => new Promise((_resolve, reject) => {
      started();
      signal!.addEventListener("abort", () => reject(new Error("Generation stopped")), { once: true });
    }));
    const app = createApp({ dataDirectory: await temp(), imageGenerator: { generate } });
    const project = (await app.inject({ method: "POST", url: "/projects", payload: {} })).json(), base = `/projects/${project.id}/canvas`;
    const workspace = (await app.inject(`${base}/workspace`)).json(), boardId = workspace.boards[0].id;
    const detail = (await app.inject(`${base}/boards/${boardId}`)).json();
    const node = createAssetGenerationNode("image", { x: 0, y: 0 });
    if (node.type !== "image") throw new Error("Expected image node");
    node.data.prompt = "Garden";
    detail.board.nodes.push(node); detail.board.editorLayout.nodes[node.id] = node.position;
    await app.inject({ method: "PUT", url: `${base}/boards/${boardId}`, payload: detail });
    await app.inject({ method: "POST", url: `${base}/boards/${boardId}/nodes/${node.id}/generate` });
    await generating;

    await app.close();
    expect((await inspectMediaJobs(project.workspacePath))[0]).toMatchObject({ status: "cancelled" });
    expect(generate).toHaveBeenCalledTimes(1);
  });
  it.each(["web-game", "asset-canvas"] as const)("generates from a saved %s document snapshot and rejects stale revisions before calling the model", async (type) => {
    const model = { provider: "test-provider", id: "test-model" };
    const response = vi.fn(() => ({ content: [{ type: "text", text: "## Rules\n\nImproved rules" }], stopReason: "stop" }));
    const streamSimple = vi.fn((_model, _context, _options) => ({ async *[Symbol.asyncIterator]() {
      const message = response();
      yield message.stopReason === "error" ? { type: "error", reason: "error", error: message } : { type: "done", reason: message.stopReason, message };
    } }));
    const modelRuntime = { getModel: () => model, getAvailable: async () => [{ ...model, input: ["text"] }], getProvider: () => undefined, hasConfiguredAuth: () => true, streamSimple } as unknown as ModelRuntime;
    const app = createApp({ dataDirectory: await temp(), createModelRuntime: async () => modelRuntime }); apps.push(app);
    const project = (await app.inject({ method: "POST", url: "/projects", payload: { type } })).json(), base = `/projects/${project.id}/canvas`;
    const original = (await app.inject({ method: "POST", url: `${base}/documents`, payload: { title: "Rules" } })).json();
    const saved = (await app.inject({ method: "PUT", url: `${base}?documentId=${original.document.id}`, payload: { ...original, document: { ...original.document, markdown: "## Rules\n\nCurrent rules" } } })).json();
    const url = `${base}/documents/${saved.document.id}/generate`;
    const payload = { instruction: "Improve the rules", model, revision: saved.revision };
    expect((await app.inject({ method: "POST", url, payload: { ...payload, revision: original.revision } })).statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: `${base}/documents/missing/generate`, payload })).statusCode).toBe(404);
    expect(streamSimple).not.toHaveBeenCalled();
    const generated = await app.inject({ method: "POST", url, payload });
    expect(generated.statusCode).toBe(200);
    expect(generated.json()).toEqual({ status: "complete", markdown: "## Rules\n\nImproved rules", model, revision: saved.revision });
    expect(JSON.parse(streamSimple.mock.calls[0]![1].messages[0].content).document).toEqual({ title: "Rules", markdown: saved.document.markdown });
    expect((await app.inject(`${base}?documentId=${saved.document.id}`)).json()).toEqual(saved);
    response.mockReturnValueOnce({ content: [], stopReason: "error" });
    const empty = await app.inject({ method: "POST", url, payload });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toMatchObject({ status: "empty", markdown: "", error: expect.stringContaining("could not generate"), revision: saved.revision });
    response.mockReturnValueOnce({ content: [{ type: "text", text: "Partial rules" }], stopReason: "length" });
    const incomplete = await app.inject({ method: "POST", url, payload });
    expect(incomplete.statusCode).toBe(200);
    expect(incomplete.json()).toMatchObject({ status: "incomplete", markdown: "Partial rules", error: expect.stringContaining("output limit"), revision: saved.revision });
    expect((await app.inject(`${base}?documentId=${saved.document.id}`)).json()).toEqual(saved);
  });
  it("generates tables from a saved snapshot and never saves invalid or truncated AI output", async () => {
    const model = { provider: "test-provider", id: "test-model" };
    const response = vi.fn(() => ({ content: [{ type: "text", text: "" }], stopReason: "stop" }));
    const streamSimple = vi.fn((_model, _context, _options) => ({ async *[Symbol.asyncIterator]() {
      const message = response();
      yield { type: "done", reason: message.stopReason, message };
    } }));
    const modelRuntime = { getModel: () => model, getAvailable: async () => [{ ...model, input: ["text"] }], getProvider: () => undefined, hasConfiguredAuth: () => true, streamSimple } as unknown as ModelRuntime;
    const app = createApp({ dataDirectory: await temp(), createModelRuntime: async () => modelRuntime }); apps.push(app);
    const project = (await app.inject({ method: "POST", url: "/projects", payload: { type: "asset-canvas" } })).json(), base = `/projects/${project.id}/canvas`;
    const original = (await app.inject({ method: "POST", url: `${base}/tables`, payload: { title: "Equipment" } })).json();
    const saved = (await app.inject({ method: "PUT", url: `${base}/tables/${original.table.id}`, payload: { ...original, table: { ...original.table, title: "Current equipment" } } })).json();
    const url = `${base}/tables/${saved.table.id}/generate`, payload = { instruction: "Add a weapon", model, revision: saved.revision };
    expect((await app.inject({ method: "POST", url, payload: { ...payload, revision: original.revision } })).statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: `${base}/tables/missing/generate`, payload })).statusCode).toBe(404);
    expect(streamSimple).not.toHaveBeenCalled();
    const candidate = { ...saved.table, title: "Generated equipment" };
    response.mockReturnValue({ content: [{ type: "text", text: JSON.stringify(candidate) }], stopReason: "stop" });
    const generated = await app.inject({ method: "POST", url, payload });
    expect(generated.statusCode).toBe(200);
    expect(generated.json()).toEqual({ status: "complete", table: candidate, model, revision: saved.revision });
    expect(JSON.parse(streamSimple.mock.calls[0]![1].messages[0].content).table).toEqual(saved.table);
    response.mockReturnValueOnce({ content: [{ type: "text", text: "invalid table" }], stopReason: "stop" });
    expect((await app.inject({ method: "POST", url, payload })).json()).toMatchObject({ status: "invalid", revision: saved.revision });
    response.mockReturnValueOnce({ content: [{ type: "text", text: JSON.stringify(candidate) }], stopReason: "length" });
    expect((await app.inject({ method: "POST", url, payload })).json()).toMatchObject({ status: "incomplete", error: expect.stringContaining("output limit") });
    expect((await app.inject(`${base}/tables/${saved.table.id}`)).json()).toEqual(saved);
  });
});
describe("design merge and validation", () => {
  it("merges independent node metadata and content edits and detects conflicting names", async () => {
    const { store, project, boardId } = await runtime(), base = (await store.board(project.id, boardId)).board;
    const local = structuredClone(base), remote = structuredClone(base);
    local.nodes[0]!.title = "Gardener"; remote.nodes[0]!.description = "Player character";
    expect(mergeCanvasDocument(base, local, remote)!.nodes[0]).toMatchObject({ title: "Gardener", description: "Player character" });
    remote.nodes[0]!.title = "Enemy";
    expect(mergeCanvasDocument(base, local, remote)).toBeUndefined();
  });
  it("merges independent title/prose edits and reports competing prose edits", () => {
    const base = createCanvasDocument("Rules");
    expect(mergeCanvasDocumentContent(base, { ...base, title: "Garden" }, { ...base, markdown: "Plant seeds" })).toMatchObject({ title: "Garden", markdown: "Plant seeds" });
    expect(mergeCanvasDocumentContent(base, { ...base, markdown: "Left" }, { ...base, markdown: "Right" })).toBeUndefined();
    // Edits to different lines both stay; the same edit on both sides comes in once.
    const rules = { ...base, markdown: "# Rules\n\nPlant seeds.\n\nWater daily.\n\nHarvest in autumn." };
    const ours = rules.markdown.replace("Plant seeds.", "Plant seeds in spring."), theirs = rules.markdown.replace("Harvest in autumn.", "Harvest in autumn.\nSell at the market.");
    expect(mergeCanvasDocumentContent(rules, { ...rules, markdown: ours }, { ...rules, markdown: theirs })?.markdown).toBe("# Rules\n\nPlant seeds in spring.\n\nWater daily.\n\nHarvest in autumn.\nSell at the market.");
    expect(mergeCanvasLines("a\nb\nc", "a\nB\nc", "a\nB\nc")).toBe("a\nB\nc");
    expect(mergeCanvasLines("a\nb\nc", "b\nc", "a\nb\nc\nd")).toBe("b\nc\nd");
    // Different edits to one line, or to lines next to each other, conflict.
    expect(mergeCanvasLines("a\nb\nc", "a\nB\nc", "a\nbee\nc")).toBeUndefined();
    expect(mergeCanvasLines("a\nb\nc\nd", "a\nB\nc\nd", "a\nb\nC\nd")).toBeUndefined();
    expect(isCanvasDocument({ ...base, content: {} })).toBe(false);
  });
  it("merges prompt/layout edits with generated output and preserves node deletions", async () => {
    const { store, project, boardId } = await runtime(), base = (await store.board(project.id, boardId)).board;
    const local = structuredClone(base), remote = structuredClone(base);
    local.nodes[0]!.position = { x: 288, y: 192 }; if (local.nodes[0]!.type === "image") local.nodes[0]!.data.prompt = "New prompt";
    if (remote.nodes[0]!.type === "image") remote.nodes[0]!.data.assetId = "output";
    expect(mergeCanvasDocument(base, local, remote)!.nodes[0]).toMatchObject({ position: { x: 288, y: 192 }, data: { prompt: "New prompt", assetId: "output" } });
    local.nodes = []; local.editorLayout.nodes = {}; expect(mergeCanvasDocument(base, local, remote)!.nodes).toEqual([]);
  });
  it("removes dangling model references and edges while merging independent animation edits", async () => {
    const { store, project, boardId } = await runtime(), base = (await store.board(project.id, boardId)).board;
    const model = createAssetGenerationNode("model-3d", { x: 0, y: 0 });
    base.nodes = [model, { id: "animation", type: "animate-3d", position: { x: 400, y: 0 }, data: { source: { type: "node", nodeId: model.id }, params: { heightMeters: 1.7 }, actionIds: [] } }];
    base.editorLayout.nodes = Object.fromEntries(base.nodes.map((node) => [node.id, node.position]));
    base.edges = [{ id: "model-link", source: model.id, target: "animation" }];
    const local = structuredClone(base), remote = structuredClone(base);
    local.nodes = local.nodes.filter((node) => node.id !== model.id);
    if (remote.nodes[1]!.type === "animate-3d") remote.nodes[1]!.data.actionIds = [1];
    const merged = mergeCanvasDocument(base, local, remote)!;
    expect(merged.nodes).toHaveLength(1);
    expect(merged.nodes[0]!.data).toMatchObject({ actionIds: [1] });
    expect(merged.nodes[0]!.data).not.toHaveProperty("source");
    expect(merged.edges).toEqual([]);
  });
});

it("sends an audio node's settings and keeps no subtitles a provider returns", async () => {
  const model = { provider: "volcengine-tts", id: "seed-audio-1.0" };
  const subtitles = { text: "Welcome", sentences: [{ text: "Welcome", startMs: 100, endMs: 800, words: [{ text: "Welcome", startMs: 100, endMs: 800 }] }] };
  const generate = vi.fn().mockResolvedValue({ bytes: Buffer.from("fixture audio"), mediaType: "audio/wav", model, metadata: { durationMs: 1000, originalDurationMs: 1200, providerRequestId: "trace-scene" }, subtitles });
  const { directory, store, project, boardId } = await runtime(fakeGenerator, "asset-canvas", undefined, { catalog: () => ({ models: [], providers: [] }), generate });
  const detail = await store.board(project.id, boardId);
  detail.board.nodes.push({ id: "scene", type: "audio", position: { x: 300, y: 0 }, data: { prompt: "Use @Audio1 behind a welcoming voice", model, params: { pitch: -3, volume: 10, output: { format: "wav", sampleRate: 48000 } } } });
  detail.board.editorLayout.nodes.scene = { x: 300, y: 0 };
  await store.saveBoard(project.id, detail.board, detail.revision);
  await store.generateNode(project.id, boardId, "scene");
  const job = await waitForJob(store, project.id);
  expect(job.status).toBe("succeeded");
  expect(generate).toHaveBeenCalledWith(expect.objectContaining({ prompt: "Use @Audio1 behind a welcoming voice", pitch: -3, volume: 10, output: { format: "wav", sampleRate: 48000 } }), expect.any(AbortSignal), expect.objectContaining({ begin: expect.any(Function) }));
  expect(generate.mock.calls[0]![0]).not.toHaveProperty("subtitles");
  expect(generate.mock.calls[0]![0]).not.toHaveProperty("references");
  const output = job.run!.files.find((file) => file.role === "audio")!;
  const manifest = await readProjectAssets(project.workspacePath), asset = manifest.assets[output.assetId!]!;
  expect(asset.audio).not.toHaveProperty("subtitles");
  await expect(readFile(path.join(project.workspacePath, `${asset.path}.srt`))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(path.join(project.workspacePath, `${asset.path}.vtt`))).rejects.toMatchObject({ code: "ENOENT" });
  expect(JSON.parse(await readFile(path.join(project.workspacePath, `${asset.path}.audio.json`), "utf8"))).toMatchObject({ metadata: { originalDurationMs: 1200 } });
  await expect(readFile(path.join(directory, "tools/runs", job.run!.id, "run.json"))).rejects.toMatchObject({ code: "ENOENT" });
});


describe("prepared 3D canvas model migration", () => {
  async function fixture() {
    const state = await runtime();
    const detail = await state.store.board(state.project.id, state.boardId);
    const generation = createAssetGenerationNode("model-3d", { x: 300, y: 400 });
    if (generation.type !== "model-3d") throw new Error("Expected 3D node");
    Object.assign(generation.data, { operation: "text", prompt: "Keep my character", model: { provider: "meshy", id: "custom-version" }, params: { targetPolycount: 2000, texture: false, pbr: false } });
    const animation: Extract<AssetCanvasNode, { type: "animate-3d" }> = {
      id: crypto.randomUUID(), type: "animate-3d", position: { x: 600, y: 400 },
      data: { actionIds: [3, 1], params: { heightMeters: 1.8 } },
    };
    detail.board.nodes.push(generation, animation);
    detail.board.editorLayout.nodes[generation.id] = generation.position;
    detail.board.editorLayout.nodes[animation.id] = animation.position;
    const before = await state.store.saveBoard(state.project.id, detail.board, detail.revision);
    const migrating = new CanvasStore(state.projects, state.tools, undefined, { model3D: [{
      source: "meshy", target: "plugin.ohmygame.meshy.meshy", models: [{ id: "custom-version", operations: ["text", "image"] }],
      processing: { id: "connection", operations: ["remesh", "retexture", "animate"] },
    }] }); stores.push(migrating);
    const folder = path.join(state.project.workspacePath, "canvas"), file = path.join(folder, "boards", `${state.boardId}.json`);
    return { ...state, before, migrating, generation, animation, folder, file };
  }
  it("migrates on owned load, rejects a stale save and preserves layout, history and native receipts", async () => {
    const { store, migrating, project, boardId, directory, folder, file, before, generation, animation } = await fixture();
    const raw = JSON.parse(await readFile(file, "utf8"));
    const history = JSON.stringify([{ input: { model: { provider: "meshy", id: "custom-version" } }, recoveryId: "original" }]);
    await writeFile(path.join(folder, "jobs.json"), history);
    const receipt = path.join(directory, "tools/model3d-tasks/original.json");
    await mkdir(path.dirname(receipt), { recursive: true });
    const paid = '{"version":1,"generate":{"fingerprint":"opaque-paid-owner","credentials":{"taskId":"paid-preview"}}}';
    await writeFile(receipt, paid);
    expect((await store.board(project.id, boardId)).revision).toBe(before.revision);
    const [first, second] = await Promise.all([migrating.board(project.id, boardId), migrating.board(project.id, boardId)]);
    expect(first.revision).toBe(second.revision);
    const expected = structuredClone(raw);
    expected.nodes.find((node: { id: string }) => node.id === generation.id).data.model.provider = "plugin.ohmygame.meshy.meshy";
    expected.nodes.find((node: { id: string }) => node.id === animation.id).data.model = { provider: "plugin.ohmygame.meshy.meshy", id: "connection" };
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(expected);
    expect(await readFile(path.join(folder, "jobs.json"), "utf8")).toBe(history);
    expect(await readFile(receipt, "utf8")).toBe(paid);
    const after = await readFile(file, "utf8");
    expect((await migrating.board(project.id, boardId)).revision).toBe(first.revision);
    expect(await readFile(file, "utf8")).toBe(after);
    await expect(migrating.saveBoard(project.id, before.board, before.revision)).rejects.toMatchObject({ statusCode: 409 });
    // A client can still send an old provider reference with a current revision.
    const editing = first.board.nodes.find(node => node.id === generation.id)!;
    if (editing.type !== "model-3d") throw new Error("Expected 3D node");
    editing.data.model = { provider: "meshy", id: "custom-version" };
    editing.data.prompt = "A changed creative direction";
    const saved = await migrating.saveBoard(project.id, first.board, first.revision);
    expect(saved.board.nodes.find(node => node.id === generation.id)).toMatchObject({ data: { model: { provider: "plugin.ohmygame.meshy.meshy", id: "custom-version" }, prompt: "A changed creative direction" } });
  });
  it.each(["future-version", "unknown-data", "malformed"])("refuses %s without replacing saved data", async (kind) => {
    const { migrating, project, boardId, file, generation } = await fixture();
    const raw = JSON.parse(await readFile(file, "utf8"));
    if (kind === "future-version") raw.version = 99;
    if (kind === "unknown-data") raw.nodes.find((node: { id: string }) => node.id === generation.id).data.future = { keep: true };
    const bytes = kind === "malformed" ? "{invalid" : JSON.stringify(raw); await writeFile(file, bytes);
    await expect(migrating.board(project.id, boardId)).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe(bytes);
  });
});

describe("MiniMax canvas model migration", () => {
  it.each([false, true])("gates migration through the app's committed startup state (%s)", async (committed) => {
    const app = createApp({ dataDirectory: await temp(), minimaxSettingsMigrated: committed }); apps.push(app);
    const project = (await app.inject({ method: "POST", url: "/projects", payload: {} })).json();
    const base = `/projects/${project.id}/canvas`;
    const workspace = (await app.inject(`${base}/workspace`)).json();
    const boardId = workspace.boards[0].id, file = path.join(project.workspacePath, "canvas", "boards", `${boardId}.json`);
    const raw = JSON.parse(await readFile(file, "utf8"));
    raw.nodes.push({ id: "legacy-video", type: "video", data: { ...createAssetGenerationNode("video", { x: 0, y: 0 }).data, prompt: "A quiet garden", references: [], model: { provider: "minimax-video-global", id: "MiniMax-H3" } } });
    const bytes = JSON.stringify(raw); await writeFile(file, bytes);
    const response = await app.inject(`${base}/boards/${boardId}`);
    expect(response.statusCode, response.body).toBe(200);
    const expected = committed ? "plugin.ohmygame.minimax.global" : "minimax-video-global";
    expect(response.json().board.nodes[0].data.model.provider).toBe(expected);
    expect(JSON.parse(await readFile(file, "utf8")).nodes[0].data.model.provider).toBe(expected);
    if (!committed) expect(await readFile(file, "utf8")).toBe(bytes);
    const editing = response.json();
    editing.board.nodes[0].data.model.provider = "minimax-video-global";
    const saved = await app.inject({ method: "PUT", url: `${base}/boards/${boardId}`, payload: editing });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().board.nodes[0].data.model.provider).toBe(expected);
  });

  async function fixture() {
    const state = await runtime();
    const detail = await state.store.board(state.project.id, state.boardId);
    const models = [
      { provider: "minimax-video-cn", id: "MiniMax-H3" },
      { provider: "minimax-video-global", id: "MiniMax-H3-Max" },
      { provider: "minimax-video-cn", id: "unknown-model" },
      { provider: "another-provider", id: "MiniMax-H3" },
    ];
    for (const model of models) {
      const node = createAssetGenerationNode("video", { x: 300, y: 400 });
      if (node.type !== "video") throw new Error("Expected video node");
      node.data.model = model;
      node.data.prompt = "Keep this creative direction";
      node.title = model.provider;
      detail.board.nodes.push(node);
      detail.board.editorLayout.nodes[node.id] = node.position;
    }
    const before = await state.store.saveBoard(state.project.id, detail.board, detail.revision);
    const migrating = new CanvasStore(state.projects, state.tools, undefined, { minimax: true });
    stores.push(migrating);
    const folder = path.join(state.project.workspacePath, "canvas");
    const file = path.join(folder, "boards", `${state.boardId}.json`);
    return { ...state, migrating, folder, file, before };
  }

  it("moves saved selections on owned load while keeping layout, history and other node data", async () => {
    const { store, migrating, project, boardId, folder, file, before } = await fixture();
    const raw = JSON.parse(await readFile(file, "utf8"));
    const index = await readFile(path.join(folder, "index.json"), "utf8");
    const jobs = "opaque historical inputs, task IDs and recovery ownership";
    await writeFile(path.join(folder, "jobs.json"), jobs);
    expect((await store.board(project.id, boardId)).revision).toBe(before.revision);
    const [first, second] = await Promise.all([migrating.board(project.id, boardId), migrating.board(project.id, boardId)]);
    expect(first.revision).toBe(second.revision);
    expect(first.revision).not.toBe(before.revision);
    const expected = structuredClone(raw);
    expected.nodes[1].data.model.provider = "plugin.ohmygame.minimax.cn";
    expected.nodes[2].data.model.provider = "plugin.ohmygame.minimax.global";
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(expected);
    expect(await readFile(path.join(folder, "index.json"), "utf8")).toBe(index);
    expect(await readFile(path.join(folder, "jobs.json"), "utf8")).toBe(jobs);
    const bytes = await readFile(file, "utf8");
    expect((await migrating.board(project.id, boardId)).revision).toBe(first.revision);
    expect(await readFile(file, "utf8")).toBe(bytes);
    await expect(migrating.saveBoard(project.id, before.board, before.revision)).rejects.toMatchObject({ statusCode: 409 });
    first.board.nodes[0]!.title = "A new edit after migration";
    const saved = await migrating.saveBoard(project.id, first.board, first.revision);
    expect(saved.board.nodes[0]!.title).toBe("A new edit after migration");
  });

  it("refuses an expanded board exceeding the byte limit without writing an unreadable file", async () => {
    const { migrating, project, boardId, file } = await fixture();
    const raw = JSON.parse(await readFile(file, "utf8"));
    raw.nodes[1].data.prompt = "";
    raw.nodes[1].data.prompt = "x".repeat(4 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(raw)) - 10);
    const text = JSON.stringify(raw); await writeFile(file, text);
    await expect(migrating.board(project.id, boardId)).rejects.toThrow("too large to migrate");
    expect(await readFile(file, "utf8")).toBe(text);
  });

  it.each(["future-version", "unknown-data", "malformed", "wrong-id"])("refuses %s without replacing the board", async (kind) => {
    const { migrating, project, boardId, file } = await fixture();
    const raw = JSON.parse(await readFile(file, "utf8"));
    if (kind === "future-version") raw.version = 99;
    if (kind === "unknown-data") raw.nodes[1].data.future = { preserve: true };
    if (kind === "wrong-id") raw.id = "another-board";
    const bytes = kind === "malformed" ? "{invalid" : JSON.stringify(raw);
    await writeFile(file, bytes);
    await expect(migrating.board(project.id, boardId)).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe(bytes);
  });
});


describe("Seedance canvas model migration", () => {
  it.each(["image", "ark-video", "byteplus-video"] as const)("notes original %s task ownership after canvas cutover without changing history", async (kind) => {
    const state = await runtime();
    const detail = await state.store.board(state.project.id, state.boardId);
    const node = createAssetGenerationNode(kind === "image" ? "image" : "video", { x: 300, y: 96 });
    if (node.type !== "image" && node.type !== "video") throw new Error("Wrong fixture");
    node.data.prompt = "Keep creative intent";
    node.data.model = kind === "image" ? { provider: "volcengine-ark", id: "doubao-seedream-5-0-pro-260628" }
      : kind === "ark-video" ? { provider: "volcengine-ark", id: "doubao-seedance-2-5-260628" }
        : { provider: "byteplus-modelark", id: "dreamina-seedance-2-0-260128" };
    detail.board.nodes.push(node); detail.board.editorLayout.nodes[node.id] = node.position;
    await state.store.saveBoard(state.project.id, detail.board, detail.revision);
    const run = vi.spyOn(state.tools, "runPrepared").mockRejectedValue(new Error("Original provider error"));
    await state.store.generateNode(state.project.id, state.boardId, node.id);
    expect((await waitForJob(state.store, state.project.id)).status).toBe("failed");
    const migrating = new CanvasStore(state.projects, state.tools, undefined, { seedance: true }); stores.push(migrating);
    await migrating.board(state.project.id, state.boardId);
    expect((await migrating.jobs(state.project.id))[0]?.error).toContain("Check its result and billing");
    expect((await inspectMediaJobs(state.project.workspacePath))[0]).toMatchObject({ error: "Original provider error", recoveryId: run.mock.calls[0]![3]?.recoveryId });
  });

  it.each([false, true])("maps image and video selections only in committed Seedance profiles (%s)", async (committed) => {
    const app = createApp({ dataDirectory: await temp(), seedanceSettingsMigrated: committed, minimaxSettingsMigrated: false }); apps.push(app);
    const project = (await app.inject({ method: "POST", url: "/projects", payload: {} })).json();
    const base = `/projects/${project.id}/canvas`, workspace = (await app.inject(`${base}/workspace`)).json();
    const boardId = workspace.boards[0].id, folder = path.join(project.workspacePath, "canvas"), file = path.join(folder, "boards", `${boardId}.json`);
    const raw = JSON.parse(await readFile(file, "utf8"));
    const cases = [
      ["image", "volcengine-ark", "doubao-seedream-5-0-pro-260628", "plugin.ohmygame.seedance.ark"],
      ["video", "volcengine-ark", "doubao-seedance-2-5-260628", "plugin.ohmygame.seedance.ark"],
      ["video", "byteplus-modelark", "dreamina-seedance-2-0-260128", "plugin.ohmygame.seedance.byteplus"],
      ["video", "volcengine-ark", "doubao-seedream-5-0-pro-260628", "volcengine-ark"],
      ["image", "byteplus-modelark", "doubao-seedream-5-0-pro-260628", "byteplus-modelark"],
      ["image", "volcengine-ark", "unknown-image", "volcengine-ark"],
      ["video", "minimax-video-global", "MiniMax-H3", "minimax-video-global"],
    ] as const;
    for (const [i, [kind, provider, id]] of cases.entries()) raw.nodes.push({ id: `legacy-${i}`, type: kind, title: "Keep creative direction", data: { ...createAssetGenerationNode(kind, { x: 0, y: 0 }).data, prompt: "A quiet garden", model: { provider, id } } });
    const bytes = JSON.stringify(raw); await writeFile(file, bytes);
    const historyFile = path.join(folder, "jobs.json"), history = "opaque paid task IDs and original inputs"; await writeFile(historyFile, history);
    const response = await app.inject(`${base}/boards/${boardId}`);
    expect(response.statusCode, response.body).toBe(200);
    const expected = structuredClone(raw);
    if (committed) for (const [i, [, , , provider]] of cases.entries()) expected.nodes[i].data.model.provider = provider;
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(expected);
    expect(await readFile(historyFile, "utf8")).toBe(history);
    if (!committed) expect(await readFile(file, "utf8")).toBe(bytes);
    const after = await readFile(file, "utf8");
    const again = await app.inject(`${base}/boards/${boardId}`);
    expect(again.json().revision).toBe(response.json().revision);
    expect(await readFile(file, "utf8")).toBe(after);
    // Saving an old selection after migration follows the same mapping.
    const editing = response.json();
    editing.board.nodes[0].data.model = { provider: "volcengine-ark", id: "doubao-seedream-5-0-pro-260628" };
    const saved = await app.inject({ method: "PUT", url: `${base}/boards/${boardId}`, payload: editing });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().board.nodes[0].data.model.provider).toBe(committed ? "plugin.ohmygame.seedance.ark" : "volcengine-ark");
    expect(await readFile(historyFile, "utf8")).toBe(history);
    const unreadable = JSON.parse(await readFile(file, "utf8"));
    unreadable.nodes[0].data.future = { preserve: true };
    const unreadableBytes = JSON.stringify(unreadable); await writeFile(file, unreadableBytes);
    const refused = await app.inject(`${base}/boards/${boardId}`);
    expect(refused.statusCode).toBe(400);
    expect(await readFile(file, "utf8")).toBe(unreadableBytes);
    expect(await readFile(historyFile, "utf8")).toBe(history);
  });
});
