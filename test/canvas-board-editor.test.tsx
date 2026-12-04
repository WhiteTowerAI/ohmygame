// @vitest-environment happy-dom
import path from "node:path";
import { act, useContext, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReactFlowProvider, type Edge, type Node } from "@xyflow/react";
import type { EditorCanvas } from "../src/renderer/editor-canvas.js";
import type { AssetCanvasNode, ImageModel, ProjectState, ToolJob } from "../src/shared/contracts.js";
import type { CanvasOp } from "../src/shared/canvas-core/ops.js";
import type { CanvasBoardDetail, CanvasNodeVersion, CanvasOpsEvent } from "../src/shared/canvas-workspace.js";
import type { CanvasAssetCatalogEntry } from "../src/shared/canvas-assets.js";
import type { ProjectCanvasNode } from "../src/shared/plugins.js";
import type { CanvasDocuments } from "../src/renderer/canvas-document-node.js";
import type { CanvasTables } from "../src/renderer/canvas-table-node.js";
import type { CanvasMediaRequest, CanvasMediaResult } from "../src/renderer/canvas-api.js";
import { MAX_ASSET_CANVAS_NODES } from "../src/shared/asset-canvas-schema.js";

type CanvasProps = Parameters<typeof EditorCanvas<Node>>[0];
type Interactions = NonNullable<React.ContextType<typeof import("../src/renderer/canvas-node-interactions.js")["CanvasInteractions"]>>;
type MediaToolbar = Parameters<typeof import("../src/renderer/canvas-media-tools.js")["MediaCanvasToolbarOverlay"]>[0];
type BatchPicker = Parameters<typeof import("../src/renderer/canvas-chain-runs.js")["BatchImagePicker"]>[0];
type GroupToolbar = Parameters<typeof import("../src/renderer/canvas-chain-runs.js")["GroupCanvasToolbarOverlay"]>[0];
const captured = { group: undefined as GroupToolbar | undefined, props: undefined as CanvasProps | undefined, interactions: undefined as Interactions | undefined, media: undefined as MediaToolbar | undefined, batch: undefined as BatchPicker | undefined };
const { CanvasInteractions } = await import("../src/renderer/canvas-node-interactions.js");
vi.doMock(path.resolve("src/renderer/editor-canvas.tsx"), async (original) => ({
  ...(await original<typeof import("../src/renderer/editor-canvas.js")>()),
  // Draws each node's body, as React Flow would, without laying them out.
  EditorCanvas: (props: CanvasProps) => {
    captured.props = props;
    // What a node's ports call.
    captured.interactions = useContext(CanvasInteractions);
    return <ReactFlowProvider><div className="react-flow">{props.nodes.map((node) => {
      const Body = props.nodeTypes![node.type!] as ComponentType<{ id: string; data: unknown; selected: boolean }>;
      return <div key={node.id} className="react-flow__node" tabIndex={0} data-id={node.id}><Body id={node.id} data={node.data} selected={Boolean(node.selected)} /></div>;
    })}{props.children}</div></ReactFlowProvider>;
  },
}));
vi.doMock(path.resolve("src/renderer/canvas-media-tools.tsx"), async (original) => ({
  ...(await original<typeof import("../src/renderer/canvas-media-tools.js")>()),
  // What the selected file's toolbar offers, and what it calls.
  MediaCanvasToolbarOverlay: (props: MediaToolbar) => { captured.media = props; return null; },
}));
vi.doMock(path.resolve("src/renderer/canvas-chain-runs.tsx"), async (original) => ({
  ...(await original<typeof import("../src/renderer/canvas-chain-runs.js")>()),
  // The images a batch run is asked for, without the project's media list.
  BatchImagePicker: (props: BatchPicker) => { captured.batch = props; return null; },
  GroupCanvasToolbarOverlay: (props: GroupToolbar) => { captured.group = props; return null; },
}));
const plugin: ProjectCanvasNode = { id: "studio/pixel:pixelate", plugin: "studio/pixel", pluginName: "Pixel", title: "Pixelate", inputs: [{ id: "image", title: "Image", accepts: "image" }, { id: "mask", title: "Mask", accepts: "image", optional: true }], params: [], output: "image" };
const model: ImageModel = { provider: "studio", providerName: "Studio", id: "painter", name: "Painter", protocol: "openai-images", sizes: [], generationOptions: [{ resolution: "1K", aspectRatio: "1:1" }], supportsReferenceImage: false, maxOutputs: 1 };
vi.doMock(path.resolve("src/renderer/api.ts"), async (original) => ({
  ...(await original<typeof import("../src/renderer/api.js")>()),
  listImageModelCatalog: async () => ({ models: [model], providers: [], defaultModel: { provider: "studio", id: "painter" }, backgroundRemovalModels: [{ provider: "studio", id: "cutout", name: "Cutout", providerName: "Studio" }] }),
  listVideoModelCatalog: async () => ({ models: [], providers: [] }),
  listAudioModelCatalog: async () => ({ models: [], providers: [] }),
  listModel3DCatalog: async () => ({ models: [], providers: [] }),
  listModel3DOperations: async () => [],
  getProjectPluginCanvas: async () => ({ nodes: [plugin] }),
  addCanvasMediaFromProject: async (_project: string, file: { path: string }) => ({ ...assets[0]!, id: `copy-${file.path}`, name: file.path }),
  // The project has a cover, so the board doesn't make one.
  getProjectCover: async () => new Blob(["cover"]),
  getProjectCoverState: async () => ({ mode: "manual" }),
}));
vi.doMock(path.resolve("src/renderer/agent-model-catalog.ts"), async (original) => ({
  ...(await original<typeof import("../src/renderer/agent-model-catalog.js")>()),
  useTextModels: () => ({ models: [], status: "ready" }),
}));
const sent: CanvasOp[][] = [];
let detail: CanvasBoardDetail;
vi.doMock(path.resolve("src/renderer/canvas-api.ts"), async (original) => ({
  ...(await original<typeof import("../src/renderer/canvas-api.js")>()),
  getCanvasBoard: async (_project: string, _board: string, known?: string) => known === detail.revision ? undefined : structuredClone(detail),
  sendCanvasOps: async (_project: string, _board: string, ops: CanvasOp[]) => { sent.push(ops); const from = detail.revision; detail = { ...detail, revision: String(Number(from) + 1) }; return { from, revision: detail.revision }; },
  saveCanvasBoardView: async (_project: string, _board: string, view: { x: number; y: number; zoom: number }) => { views.push(view); },
  listCanvasJobs: async () => jobs,
  getCanvasBoardVersions: async () => versions,
  runCanvasMedia: async (_project: string, input: CanvasMediaRequest): Promise<CanvasMediaResult> => {
    mediaRuns.push(input);
    if (input.operation === "transcribe-audio") return { kind: "text", text: "Hold the bridge." };
    return { kind: "assets", assets: ["left", "right"].map((id) => ({ ...assets[0]!, id, name: `${id}.png` })) };
  },
  generateCanvasText: async (_project: string, instruction: string, model: { provider: string; id: string }) => { written.push({ instruction, sent: sent.length }); return { text: "Sir Aldric", model }; },
  regenerateCanvasFrom: async (_project: string, _board: string, nodeId: string) => { regenerated.push({ nodeId, sent: sent.length }); return { nodes: [nodeId], job: job(nodeId, "running") }; },
  generateCanvasMedia: async (_project: string, boardId: string, nodeId: string) => { started.push({ nodeId, sent: sent.length }); await startAnswer; return job(nodeId, "running", { id: `${nodeId}-job` }); },
}));
const mediaRuns: CanvasMediaRequest[] = [];
const regenerated: Array<{ nodeId: string; sent: number }> = [];
const written: Array<{ instruction: string; sent: number }> = [];
let jobs: ToolJob[] = [];
let versions: Record<string, CanvasNodeVersion[]> = {};
const started: Array<{ nodeId: string; sent: number }> = [];
/** Holds the daemon's answer to a request to start a run. */
let startAnswer: Promise<void> | undefined;
const job = (nodeId: string, status: ToolJob["status"], more: Partial<ToolJob> = {}): ToolJob => ({ id: `${nodeId}-${status}`, toolId: "generate-image", createdAt: "2026-12-04T00:00:00Z", status, title: "Knight", context: { projectId: "p1", boardId: "main", nodeId }, ...more });
let event: (event: CanvasOpsEvent) => void = () => {};
let jobsChanged: () => void = () => {};
vi.doMock(path.resolve("src/renderer/canvas-sync.ts"), () => ({
  followCanvasOps: (_project: string, listener: typeof event) => { event = listener; return () => {}; },
  followCanvasChanges: (_project: string, scope: string, listener: () => void) => { if (scope === "jobs") jobsChanged = listener; return () => {}; },
}));

vi.doMock(path.resolve("src/renderer/asset-canvas-clipboard.ts"), async (original) => {
  const actual = await original<typeof import("../src/renderer/asset-canvas-clipboard.js")>();
  // The system clipboard holds what was last copied here.
  return { ...actual, writeCanvasClipboard: async () => true, readCanvasClipboard: async () => actual.lastCanvasClipboard() };
});
const selections: string[][] = [];

const { CanvasBoardEditor, formOffset } = await import("../src/renderer/canvas-board-editor.js");
const { ToastProvider } = await import("../src/renderer/ui/index.js");
const { CanvasTableStorage } = await import("../src/renderer/canvas-table-storage.js");

const nodes: AssetCanvasNode[] = [
  { id: "brief", type: "text", position: { x: 0, y: 0 }, width: 300, height: 190, data: { text: "A knight", instruction: "" } },
  { id: "notes", type: "text", position: { x: 700, y: 0 }, width: 300, height: 190, data: { text: "", instruction: "", references: [{ type: "node", nodeId: "brief" }] } },
  // A group listed after what it holds is still drawn behind it.
  { id: "hero", type: "group", position: { x: 0, y: 400 }, width: 600, height: 400, data: { name: "Hero" } },
  { id: "render", type: "image", position: { x: 1100, y: 0 }, data: { prompt: "Knight", promptSource: { type: "node", nodeId: "brief" }, model: { provider: "studio", id: "painter" }, params: { resolution: "1K", aspectRatio: "1:1" }, images: [] } },
];
const project = { id: "p1", type: "asset-canvas" } as ProjectState;
const assets: CanvasAssetCatalogEntry[] = ["first", "second"].map((id) => ({ id, name: `${id}.png`, path: `.ohmygame/media/${id}.png`, mediaType: "image", contentType: "image/png", size: 5, createdAt: "2026-12-04T00:00:00Z" }));
let root: ReturnType<typeof createRoot>, container: HTMLDivElement;
const doc = (markdown: string) => ({ id: "lore", title: "Lore", markdown, revision: "1", source: "canvas/documents/lore.md", main: false });
let documents: CanvasDocuments, tables: CanvasTables;
const editor = () => <ToastProvider><CanvasBoardEditor project={project} boardId="main" documents={documents} tables={tables} assets={assets} onSelectionChange={(nodes) => selections.push(nodes.map((node) => node.id))} onSaveStyleSkill={saveStyle} onSaveReady={(save) => { saveBoard = save; }} /></ToastProvider>;
const flowNodes = () => captured.props!.nodes as Node<{ node: AssetCanvasNode }>[];
const saveStyle = vi.fn();
/** Where the board was moved to, as written, and how the workspace saves the board. */
const views: { x: number; y: number; zoom: number }[] = [];
let saveBoard: (() => Promise<void>) | undefined;
const flush = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(1_000); }); };

describe("the canvas board editor", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    sent.length = 0; started.length = 0; mediaRuns.length = 0; regenerated.length = 0; written.length = 0; captured.media = undefined; captured.batch = undefined; captured.group = undefined; selections.length = 0; jobs = []; versions = {}; views.length = 0; startAnswer = undefined;
    detail = { revision: "1", board: { id: "main", version: 2, viewport: { width: 1280, height: 720 }, nodes: structuredClone(nodes), edges: [], editorLayout: { version: 1, nodes: {}, viewport: { x: 0, y: 0, zoom: 1 }, view: "canvas" } } };
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    documents = { projectId: "p1", documents: [doc("A knight who guards the bridge.")], generations: {}, update: vi.fn(), add: vi.fn(async () => "new-doc"), changeGeneration: vi.fn(), flush: vi.fn(async () => undefined) } as unknown as CanvasDocuments;
    const storage = new CanvasTableStorage("p1");
    await storage.sync({ tables: [{ version: 1, id: "stats", title: "Stats", columns: [{ id: "hp", title: "HP", type: "number" }], rows: [], revision: "1", source: "canvas/tables/stats.json" }] });
    tables = { storage, open: vi.fn(), add: vi.fn(async () => "new-table") };
    await act(async () => { root.render(editor()); });
    await flush();
  });
  afterEach(() => { act(() => root.unmount()); container.remove(); vi.useRealTimers(); });

  it("draws the board from its nodes, groups first, with a line for what each node reads", () => {
    expect(flowNodes().map((node) => node.id)).toEqual(["brief", "notes", "hero", "render"]);
    expect(captured.props!.edges!.map((edge: Edge) => [edge.source, edge.target])).toEqual([["brief", "notes"], ["brief", "render"]]);
    expect(captured.props!.defaultViewport).toEqual({ x: 0, y: 0, zoom: 1 });
  });

  it("sends a drop into a group as one change, and undoes it", async () => {
    const brief = flowNodes()[0]!;
    act(() => {
      captured.props!.onNodeDragStart?.({} as never, brief, [brief]);
      captured.props!.onNodesChange?.([{ type: "position", id: "brief", position: { x: 100, y: 500 }, dragging: true }]);
    });
    act(() => captured.props!.onNodeDragStop?.({} as never, flowNodes()[0]!, [flowNodes().find((node) => node.id === "brief")!]));
    await flush();
    expect(sent).toEqual([[{ op: "update-node", id: "brief", patch: { position: { x: 100, y: 100 }, parentId: "hero" } }]]);
    expect(flowNodes().map((node) => [node.id, node.parentId])).toEqual([["hero", undefined], ["brief", "hero"], ["notes", undefined], ["render", undefined]]);
    act(() => { container.querySelector<HTMLElement>(".canvas-surface")!.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, ctrlKey: true, bubbles: true })); });
    await flush();
    expect(sent[1]).toEqual([{ op: "update-node", id: "brief", patch: { position: { x: 0, y: 0 }, parentId: null } }]);
  });

  it("removes a node with what reads it, and connects one node to another", async () => {
    act(() => captured.props!.onDelete?.({ nodes: [flowNodes()[0]!], edges: captured.props!.edges! }));
    await flush();
    expect(sent[0]).toEqual(expect.arrayContaining([{ op: "remove-node", id: "brief" }, { op: "update-node", id: "notes", patch: { data: { references: [] } } }, { op: "update-node", id: "render", patch: { data: { promptSource: null } } }]));
    expect(sent[0]).toHaveLength(3);
    expect(captured.props!.isValidConnection?.({ source: "notes", target: "hero", sourceHandle: null, targetHandle: null })).toBe(false);
    act(() => captured.props!.onConnect?.({ source: "notes", target: "notes", sourceHandle: null, targetHandle: null }));
    await flush();
    expect(sent).toHaveLength(1);
  });

  it("shows what the agent or another window changes as it happens", async () => {
    // React Flow has measured the brief; a change to it from elsewhere keeps that, so its ports stay in place.
    act(() => captured.props!.onNodesChange?.([{ type: "dimensions", id: "brief", dimensions: { width: 300, height: 190 } }]));
    act(() => event({ boardId: "main", from: "1", revision: "2", ops: [
      { op: "add-node", node: { id: "idea", type: "text", position: { x: 0, y: 900 }, data: { text: "From the agent", instruction: "" } } },
      { op: "update-node", id: "brief", patch: { width: 320, data: { text: "A knight, from the agent" } } },
    ] }));
    expect(flowNodes().map((node) => node.id)).toContain("idea");
    expect(flowNodes().find((node) => node.id === "brief")).toMatchObject({ width: 320, measured: { width: 300, height: 190 } });
    expect(sent).toEqual([]);
  });

  it("sends typing in a node's form as one change, then runs it and shows how the run went", async () => {
    select("render");
    const prompt = node("render").querySelector<HTMLTextAreaElement>('textarea[aria-label="Image prompt"]')!;
    type(prompt, "Knight,"); type(prompt, "Knight, front view");
    await flush();
    expect(sent).toEqual([[{ op: "update-node", id: "render", patch: { data: { prompt: "Knight," } } }, { op: "update-node", id: "render", patch: { data: { prompt: "Knight, front view" } } }]]);
    act(() => node("render").querySelector<HTMLButtonElement>('button[aria-label="Generate image"]')!.click());
    await flush();
    // The prompt reached the daemon before the run started.
    expect(started).toEqual([{ nodeId: "render", sent: 1 }]);
    expect(node("render").querySelector(".canvas-media-generation")).not.toBeNull();
    jobs = [job("render", "failed", { error: "The provider refused the prompt" })];
    await act(async () => { jobsChanged(); });
    await flush();
    const status = node("render").querySelector(".canvas-node-status")!;
    expect([status.textContent, status.getAttribute("title")]).toEqual(["Failed", "The provider refused the prompt"]);
    expect(node("render").querySelector(".canvas-media-generation")).toBeNull();
    // A run waits for the documents it may read; one that can't be saved stops it.
    vi.mocked(documents.flush).mockRejectedValueOnce(new Error("The document couldn't be saved"));
    act(() => node("render").querySelector<HTMLButtonElement>('button[aria-label="Generate image"]')!.click());
    await flush();
    expect(started).toHaveLength(1);
    expect(node("render").textContent).toContain("The document couldn't be saved");
  });

  it("opens a node's form only while it is the only node selected", async () => {
    act(() => event({ boardId: "main", from: "1", revision: "2", ops: [{ op: "update-node", id: "render", patch: { data: { assetId: "first" } } }] }));
    detail = { ...detail, revision: "2" };
    await flush();
    const forms = () => ["brief", "render"].filter((id) => node(id).querySelector(".canvas-node-auxiliary"));
    select("render");
    expect(forms()).toEqual(["render"]);
    expect(captured.media).toMatchObject({ mediaType: "image", formOpen: true });
    select("brief");
    expect(forms()).toEqual([]);
    // The picture's toolbar sits where its form would be, so it knows the form is closed.
    expect(captured.media).toMatchObject({ mediaType: "image", formOpen: false });
    act(() => captured.props!.onNodesChange?.([{ type: "select", id: "render", selected: false }]));
    expect(forms()).toEqual(["brief"]);
  });

  it("marks a node out of date when what it read has changed since its run", async () => {
    act(() => event({ boardId: "main", from: "1", revision: "2", ops: [{ op: "update-node", id: "render", patch: { data: { assetId: "made" } } }] }));
    jobs = [job("render", "succeeded", { upstream: { brief: "an older brief" } })];
    await act(async () => { jobsChanged(); });
    await flush();
    expect(node("render").querySelector(".canvas-node-stale")?.textContent).toBe("Out of date");
    expect(node("brief").querySelector(".canvas-node-stale")).toBeNull();
  });

  it("runs the chain again from an out-of-date node once asked, or at once from the menu", async () => {
    act(() => event({ boardId: "main", from: "1", revision: "2", ops: [{ op: "update-node", id: "render", patch: { data: { assetId: "made" } } }] }));
    jobs = [job("render", "succeeded", { upstream: { brief: "an older brief" } })];
    await act(async () => { jobsChanged(); });
    await flush();
    act(() => node("render").querySelector<HTMLButtonElement>(".canvas-node-stale")!.click());
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Run this node and the ones after it?");
    await act(async () => [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Run")!.click());
    await flush();
    expect(regenerated).toEqual([{ nodeId: "render", sent: 0 }]);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    act(() => captured.props!.onOpenMenu?.({ kind: "node", nodeId: "brief", screenPosition: { x: 10, y: 10 }, flowPosition: { x: 0, y: 0 } }));
    await act(async () => menuItem("Regenerate from here").click());
    await flush();
    expect(regenerated.map((run) => run.nodeId)).toEqual(["render", "brief"]);
  });

  it("runs the chain after an image once per picked image, each copy in its own group", async () => {
    act(() => event({ boardId: "main", from: "1", revision: "2", ops: [
      { op: "add-node", node: { id: "pic", type: "asset", position: { x: 0, y: 1400 }, data: { assetId: "first", mediaType: "image" } } },
      { op: "add-node", node: { id: "edit", type: "image", position: { x: 600, y: 1400 }, data: { prompt: "Cut it out", model: { provider: "studio", id: "painter" }, params: { resolution: "1K", aspectRatio: "1:1" }, images: [{ type: "node", nodeId: "pic" }] } } },
    ] }));
    detail = { ...detail, revision: "2" };
    await flush();
    act(() => captured.props!.onOpenMenu?.({ kind: "node", nodeId: "pic", screenPosition: { x: 10, y: 10 }, flowPosition: { x: 0, y: 0 } }));
    act(() => menuItem("Run with several images").click());
    expect(captured.batch).toMatchObject({ sourceId: "pic" });
    await act(async () => captured.batch!.onPick([{ projectId: "p1", path: "a.png" }, { projectId: "p1", path: "b.png" }] as Parameters<BatchPicker["onPick"]>[0]));
    await flush();
    const added = sent[0]!.map((op) => op.op === "add-node" ? op.node : undefined);
    expect(added.map((copy) => copy?.type)).toEqual(["group", "asset", "image", "group", "asset", "image"]);
    expect(added[1]).toMatchObject({ parentId: added[0]!.id, data: { assetId: "copy-a.png", mediaType: "image" } });
    expect(added[2]).toMatchObject({ parentId: added[0]!.id, data: { images: [{ type: "node", nodeId: added[1]!.id }] } });
    // Each copy runs from its image, once the copies are on the board.
    expect(regenerated).toEqual([{ nodeId: added[1]!.id, sent: 1 }, { nodeId: added[4]!.id, sent: 1 }]);
  });

  it("runs a selected group's nodes, each after what it reads, and says what failed", async () => {
    act(() => event({ boardId: "main", from: "1", revision: "2", ops: [
      { op: "add-node", node: { id: "batch", type: "group", position: { x: 0, y: 2000 }, width: 1200, height: 600, data: { name: "Batch" } } },
      { op: "add-node", node: { id: "line", type: "text", title: "Name", parentId: "batch", position: { x: 20, y: 60 }, data: { text: "", instruction: "Name a knight", model: { provider: "studio", id: "writer" } } } },
      { op: "add-node", node: { id: "art", type: "image", title: "Portrait", parentId: "batch", position: { x: 500, y: 60 }, data: { prompt: "", promptSource: { type: "node", nodeId: "line" }, model: { provider: "studio", id: "painter" }, params: { resolution: "1K", aspectRatio: "1:1" }, images: [] } } },
    ] }));
    detail = { ...detail, revision: "2" };
    await flush();
    select("batch");
    expect(captured.group).toMatchObject({ canExecute: true });
    await act(async () => captured.group!.onExecute());
    await flush();
    // The text is written and sent before the image that reads it starts.
    expect(written).toEqual([{ instruction: "Name a knight", sent: 0 }]);
    expect(sent[0]).toEqual([{ op: "update-node", id: "line", patch: expect.objectContaining({ data: expect.objectContaining({ text: "Sir Aldric" }) }) }]);
    expect(started).toEqual([{ nodeId: "art", sent: 1 }]);
    expect(captured.group).toMatchObject({ canExecute: false });
    jobs = [job("art", "failed", { error: "Out of credit" })];
    await act(async () => { jobsChanged(); });
    await flush();
    expect(document.body.textContent).toContain("Portrait: Out of credit");
    expect(captured.group).toMatchObject({ canExecute: true });
  });

  it("groups the selected nodes as one change, and deletes a group with what it holds", async () => {
    const surface = () => container.querySelector<HTMLElement>(".canvas-surface")!;
    const parents = () => Object.fromEntries(flowNodes().map((node) => [node.id, node.data.node.parentId]));
    act(() => captured.props!.onNodesChange?.(["brief", "notes"].map((id) => ({ type: "select" as const, id, selected: true }))));
    act(() => { surface().dispatchEvent(new KeyboardEvent("keydown", { key: "g", metaKey: true, ctrlKey: true, bubbles: true })); });
    await flush();
    expect(sent).toHaveLength(1);
    const added = sent[0]!.find((op) => op.op === "add-node"), group = added?.op === "add-node" ? added.node.id : "";
    expect(added).toMatchObject({ node: { type: "group" } });
    expect(parents()).toMatchObject({ brief: group, notes: group });
    // Deleting the group takes what it holds; one undo brings it all back.
    act(() => captured.props!.onDelete!({ nodes: [flowNodes().find((node) => node.id === group)!], edges: [] }));
    await flush();
    expect(flowNodes().map((node) => node.id)).toEqual(["hero", "render"]);
    act(() => { surface().dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, ctrlKey: true, bubbles: true })); });
    expect(parents()).toMatchObject({ brief: group, notes: group });
    expect(flowNodes().find((node) => node.id === "render")!.data.node.data).toMatchObject({ promptSource: { type: "node", nodeId: "brief" } });
  });

  /** A group of two images, the second reading the first. */
  async function addBatch() {
    const image = (id: string, images: { type: "node"; nodeId: string }[], x: number): AssetCanvasNode => ({ id, type: "image", parentId: "batch", position: { x, y: 60 }, data: { prompt: "Knight", model: { provider: "studio", id: "painter" }, params: { resolution: "1K", aspectRatio: "1:1" }, images } });
    act(() => event({ boardId: "main", from: "1", revision: "2", ops: [
      { op: "add-node", node: { id: "batch", type: "group", position: { x: 0, y: 2000 }, width: 1200, height: 600, data: { name: "Batch" } } },
      { op: "add-node", node: image("first", [], 20) },
      { op: "add-node", node: image("second", [{ type: "node", nodeId: "first" }], 500) },
    ] }));
    detail = { ...detail, revision: "2" };
    await flush();
  }
  const finishFirst = async () => {
    jobs = [job("first", "succeeded", { id: "first-job" })];
    await act(async () => { jobsChanged(); });
  };

  it("goes on with a group once a job ends, even before the request that started it answers", async () => {
    await addBatch();
    let answer!: () => void;
    startAnswer = new Promise((resolve) => { answer = resolve; });
    select("batch");
    await act(async () => captured.group!.onExecute());
    await flush();
    expect(started.map((run) => run.nodeId)).toEqual(["first"]);
    // The daemon's list says the job ended before its answer to the request arrives.
    await finishFirst();
    startAnswer = undefined;
    await act(async () => { answer(); });
    await flush();
    expect(started.map((run) => run.nodeId)).toEqual(["first", "second"]);
  });

  it("waits in a group for a node already running, without starting it again", async () => {
    await addBatch();
    jobs = [job("first", "running", { id: "first-job" })];
    await act(async () => { jobsChanged(); });
    select("batch");
    await act(async () => captured.group!.onExecute());
    await flush();
    expect(started).toEqual([]);
    await finishFirst();
    await flush();
    expect(started.map((run) => run.nodeId)).toEqual(["second"]);
  });

  it("steps through a node's versions still in the project, and marks the ones the agent made", async () => {
    act(() => event({ boardId: "main", from: "1", revision: "2", ops: [{ op: "update-node", id: "render", patch: { data: { assetId: "second" } } }] }));
    versions = { render: [{ jobId: "a", assetId: "first", createdAt: "2026-12-04T00:00:00Z" }, { jobId: "deleted", assetId: "gone", createdAt: "2026-12-04T00:00:30Z" }, { jobId: "b", assetId: "second", createdAt: "2026-12-04T00:01:00Z", by: "agent" }] };
    await act(async () => { jobsChanged(); });
    await flush();
    const header = () => node("render").querySelector(".canvas-node-label")!;
    expect(header().querySelector(".canvas-node-versions small")?.textContent).toBe("2/2");
    expect(header().querySelector(".canvas-node-status.is-accent")?.textContent).toBe("Agent");
    act(() => header().querySelector<HTMLButtonElement>('button[aria-label="Previous version"]')!.click());
    await flush();
    expect(sent).toEqual([[{ op: "update-node", id: "render", patch: { data: { assetId: "first" } } }]]);
    expect(header().querySelector(".canvas-node-versions small")?.textContent).toBe("1/2");
    expect(header().querySelector(".canvas-node-status.is-accent")).toBeNull();
    expect(header().querySelector<HTMLButtonElement>('button[aria-label="Previous version"]')!.disabled).toBe(true);
  });

  it("shows document, table, file and plugin nodes with what they hold", async () => {
    act(() => event({ boardId: "main", from: "1", revision: "2", ops: [
      { op: "add-node", node: { id: "story", type: "document", position: { x: 0, y: 1400 }, width: 360, height: 300, data: { documentId: "lore" } } },
      { op: "add-node", node: { id: "sheet", type: "table", position: { x: 500, y: 1400 }, width: 480, height: 300, data: { tableId: "stats" } } },
      { op: "add-node", node: { id: "readme", type: "file", position: { x: 1100, y: 1400 }, data: { path: "docs/README.md" } } },
      // The agent may add a document without a size.
      { op: "add-node", node: { id: "brief-doc", type: "document", position: { x: 0, y: 2000 }, data: { documentId: "lore" } } },
      { op: "add-node", node: { id: "pixel", type: "plugin", position: { x: 1500, y: 1400 }, data: { node: plugin.id, params: {}, inputs: { image: [{ type: "node", nodeId: "render" }] } } } },
      // An image reads the document as its prompt.
      { op: "update-node", id: "render", patch: { data: { promptSource: { type: "node", nodeId: "story" } } } },
    ] }));
    await flush();
    expect(node("story").querySelector(".canvas-node-label")?.textContent).toContain("Lore");
    expect(node("story").textContent).toContain("A knight who guards the bridge.");
    expect(node("sheet").querySelector(".canvas-node-label")?.textContent).toContain("Stats");
    expect(node("readme").textContent).toContain("README.md");
    // A document without a size takes a document's size, not its whole text's.
    expect(flowNodes().find((candidate) => candidate.id === "brief-doc")).toMatchObject({ width: 360, height: 330 });
    expect(node("pixel").textContent).toContain("Pixelate");
    // Its inputs are in its form, each picking what it reads from the board.
    select("pixel");
    const rows = [...node("pixel").querySelectorAll(".canvas-plugin-input")].map((row) => row.textContent);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toContain("Mask");
    act(() => node("pixel").querySelector<HTMLButtonElement>('button[aria-label="Pick Mask from the canvas"]')!.click());
    expect(container.querySelector(".canvas-reference-mode")).not.toBeNull();
    act(() => captured.props!.onNodeClick!({} as React.MouseEvent, flowNodes().find((candidate) => candidate.id === "render")!));
    await flush();
    expect(sent.at(-1)).toEqual([{ op: "update-node", id: "pixel", patch: { data: { inputs: { mask: [{ type: "node", nodeId: "render" }] } } } }]);
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    act(() => captured.props!.onNodesChange?.([{ type: "select", id: "pixel", selected: false }]));
    select("render");
    const linked = () => node("render").querySelector(".canvas-text-reference")?.getAttribute("title");
    expect(linked()).toBe("A knight who guards the bridge.");
    // A new draft of the document shows on its node and on what reads it.
    documents = { ...documents, documents: [doc("A knight who guards the gate.")] } as CanvasDocuments;
    await act(async () => { root.render(editor()); });
    expect(node("story").textContent).toContain("A knight who guards the gate.");
    expect(linked()).toBe("A knight who guards the gate.");
  });

  it("adds a document node for a new document, and a plugin's node", async () => {
    act(() => captured.props!.onOpenMenu?.({ kind: "add", screenPosition: { x: 10, y: 10 }, flowPosition: { x: 40, y: 1200 } }));
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) => item.textContent === "Document")!.click());
    await flush();
    expect(documents.add).toHaveBeenCalled();
    expect(sent[0]).toEqual([{ op: "add-node", node: expect.objectContaining({ type: "document", position: { x: 40, y: 1200 }, data: { documentId: "new-doc" } }) }]);
    act(() => captured.props!.onOpenMenu?.({ kind: "add", screenPosition: { x: 10, y: 10 }, flowPosition: { x: 40, y: 1600 } }));
    act(() => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) => item.textContent === "Pixelate")!.click());
    await flush();
    expect(sent[1]).toEqual([{ op: "add-node", node: expect.objectContaining({ type: "plugin", data: { node: plugin.id, params: {}, inputs: {} } }) }]);
  });

  it("copies and pastes nodes, which become the selection, and tells chat what is selected", async () => {
    select("brief");
    expect(selections.at(-1)).toEqual(["brief"]);
    act(() => captured.props!.onOpenMenu?.({ kind: "node", nodeId: "brief", screenPosition: { x: 10, y: 10 }, flowPosition: { x: 0, y: 0 } }));
    act(() => menuItem("Copy").click());
    act(() => captured.props!.onOpenMenu?.({ kind: "pane", screenPosition: { x: 10, y: 10 }, flowPosition: { x: 400, y: 1600 } }));
    act(() => menuItem("Paste").click());
    await flush();
    const [pasted] = sent[0]!;
    expect(pasted).toEqual({ op: "add-node", node: expect.objectContaining({ type: "text", position: { x: 400, y: 1600 }, data: { text: "A knight", instruction: "" } }) });
    const copyId = pasted!.op === "add-node" ? pasted!.node.id : "";
    expect(copyId).not.toBe("brief");
    expect(flowNodes().filter((node) => node.selected).map((node) => node.id)).toEqual([copyId]);
    expect(selections.at(-1)).toEqual([copyId]);
    // Duplicating puts a copy a little below and right.
    act(() => { container.querySelector<HTMLElement>(".canvas-surface")!.dispatchEvent(new KeyboardEvent("keydown", { key: "d", metaKey: true, ctrlKey: true, bubbles: true })); });
    await flush();
    expect(sent[1]).toEqual([{ op: "add-node", node: expect.objectContaining({ type: "text", position: { x: 440, y: 1640 } }) }]);
  });

  it("imports uploaded and dropped files as nodes, each import one change", async () => {
    act(() => captured.props!.onOpenMenu?.({ kind: "pane", screenPosition: { x: 10, y: 10 }, flowPosition: { x: 400, y: 1600 } }));
    const input = document.querySelector<HTMLInputElement>('.canvas-context-menu input[type="file"]')!;
    Object.defineProperty(input, "files", { value: [new File(["# Lore"], "Lore.md")], configurable: true });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
    await flush();
    expect(documents.update).toHaveBeenCalledWith("new-doc", { title: "Lore", markdown: "# Lore" });
    expect(sent[0]).toEqual([{ op: "add-node", node: expect.objectContaining({ type: "document", position: { x: 400, y: 1600 }, data: { documentId: "new-doc" } }) }]);
    const id = sent[0]![0]!.op === "add-node" ? sent[0]![0]!.node.id : "";
    expect(flowNodes().filter((node) => node.selected).map((node) => node.id)).toEqual([id]);
    // A file dropped on the board comes in the same way.
    const drop = Object.assign(new Event("drop", { bubbles: true, cancelable: true }), { dataTransfer: { types: ["Files"], items: [], files: [new File(["more"], "Notes.txt")] } });
    await act(async () => { container.querySelector(".canvas-surface")!.dispatchEvent(drop); });
    await flush();
    expect(drop.defaultPrevented).toBe(true);
    expect(documents.update).toHaveBeenCalledWith("new-doc", { title: "Notes", markdown: "more" });
    expect(sent[1]).toEqual([{ op: "add-node", node: expect.objectContaining({ type: "document" }) }]);
  });

  it("adds a node from a port, reading the port's node or read by it, as one change", async () => {
    act(() => captured.interactions!.openPort("brief", "source", { x: 10, y: 10 }));
    expect([...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent)).toEqual(expect.arrayContaining(["Text", "Document", "Image", "Video", "Audio"]));
    await act(async () => menuItem("Image").click());
    await flush();
    expect(sent[0]).toEqual([{ op: "add-node", node: expect.objectContaining({ type: "image", data: expect.objectContaining({ promptSource: { type: "node", nodeId: "brief" } }) }) }]);
    const added = sent[0]![0]!.op === "add-node" ? sent[0]![0]!.node : undefined;
    expect(added!.position.x).toBeGreaterThan(300);
    expect(flowNodes().filter((node) => node.selected).map((node) => node.id)).toEqual([added!.id]);
    // From an input port, the new node is what the port's node reads.
    act(() => captured.interactions!.openPort("notes", "target", { x: 10, y: 10 }));
    expect(menuItem("Pick from canvas")).toBeTruthy();
    await act(async () => menuItem("Text").click());
    await flush();
    const [node, change] = sent[1]!;
    expect(node).toEqual({ op: "add-node", node: expect.objectContaining({ type: "text" }) });
    expect(change).toEqual({ op: "update-node", id: "notes", patch: { data: { references: [{ type: "node", nodeId: "brief" }, { type: "node", nodeId: node!.op === "add-node" ? node!.node.id : "" }] } } });
    // One undo takes back the node and the reference together.
    act(() => { container.querySelector<HTMLElement>(".canvas-surface")!.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, ctrlKey: true, bubbles: true })); });
    expect(flowNodes().find((flow) => flow.id === (node!.op === "add-node" ? node!.node.id : ""))).toBeUndefined();
    expect(flowNodes().find((flow) => flow.id === "notes")!.data.node.data).toMatchObject({ references: [{ type: "node", nodeId: "brief" }] });
  });

  it("picks references by clicking nodes, and links a plugin node through its one port to the input that takes it", async () => {
    act(() => captured.interactions!.pickReferences("render"));
    expect(container.querySelector(".canvas-reference-mode")?.textContent).toContain("1 linked");
    const shown = () => Object.fromEntries(flowNodes().map((node) => [node.id, node.className]));
    expect(shown()).toMatchObject({ render: "canvas-reference-target", brief: "canvas-reference-selected", notes: "canvas-reference-candidate", hero: "canvas-reference-unavailable" });
    act(() => captured.props!.onNodeClick!({} as React.MouseEvent, flowNodes().find((node) => node.id === "notes")!));
    await flush();
    expect(sent[0]).toEqual([{ op: "update-node", id: "render", patch: { data: { promptSource: { type: "node", nodeId: "notes" } } } }]);
    // A focused node is picked from the keyboard too: Enter on the linked node unlinks it.
    act(() => { node("notes").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await flush();
    expect(sent[1]).toEqual([{ op: "update-node", id: "render", patch: { data: { promptSource: null } } }]);
    // Parked behind another panel, the board leaves Escape to that panel.
    const parent = container.parentElement!, parked = document.createElement("div");
    parked.className = "dock-parking";
    parent.append(parked);
    parked.append(container);
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(container.querySelector(".canvas-reference-mode")).not.toBeNull();
    parent.append(container);
    parked.remove();
    // Escape ends it; the nodes look as before.
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(container.querySelector(".canvas-reference-mode")).toBeNull();
    expect(flowNodes().every((node) => node.className === undefined)).toBe(true);
    // A plugin node has one input port; a line drawn to it goes to the first empty input that takes it.
    act(() => event({ boardId: "main", from: detail.revision, revision: "9", ops: [{ op: "add-node", node: { id: "pixel", type: "plugin", position: { x: 0, y: 1400 }, data: { node: plugin.id, params: {}, inputs: {} } } }] }));
    detail = { ...detail, revision: "9" };
    await flush();
    const line = (source: string) => ({ source, target: "pixel", sourceHandle: null, targetHandle: null });
    expect(captured.props!.isValidConnection!(line("render"))).toBe(true);
    act(() => captured.props!.onConnect!(line("render")));
    await flush();
    expect(sent[2]).toEqual([{ op: "update-node", id: "pixel", patch: { data: { inputs: { image: [{ type: "node", nodeId: "render" }] } } } }]);
    expect(captured.props!.edges!.find((edge: Edge) => edge.target === "pixel")).toMatchObject({ source: "render" });
    expect(captured.props!.edges!.find((edge: Edge) => edge.target === "pixel")!.targetHandle).toBeUndefined();
    // Text goes to no image input; a second picture goes to the input still empty.
    expect(captured.props!.isValidConnection!(line("brief"))).toBe(false);
    act(() => event({ boardId: "main", from: detail.revision, revision: "10", ops: [{ op: "add-node", node: { id: "pic", type: "asset", position: { x: 0, y: 2400 }, data: { assetId: "first", mediaType: "image" } } }] }));
    detail = { ...detail, revision: "10" };
    await flush();
    expect(flowNodes().map((node) => node.id)).toContain("pic");
    act(() => captured.props!.onConnect!(line("pic")));
    await flush();
    expect(sent[3]).toEqual([{ op: "update-node", id: "pixel", patch: { data: { inputs: { mask: [{ type: "node", nodeId: "pic" }] } } } }]);
    // Each input takes one file, so with both full nothing more connects.
    act(() => event({ boardId: "main", from: detail.revision, revision: "11", ops: [{ op: "add-node", node: { id: "pic2", type: "asset", position: { x: 0, y: 3400 }, data: { assetId: "first", mediaType: "image" } } }] }));
    detail = { ...detail, revision: "11" };
    await flush();
    expect(captured.props!.isValidConnection!(line("pic2"))).toBe(false);
  });

  it("views a node's file full size from its menu or its picture", async () => {
    act(() => event({ boardId: "main", from: "1", revision: "2", ops: [{ op: "add-node", node: { id: "pic", type: "asset", position: { x: 0, y: 1400 }, data: { assetId: "first", mediaType: "image" } } }] }));
    detail = { ...detail, revision: "2" };
    await flush();
    act(() => captured.props!.onOpenMenu?.({ kind: "node", nodeId: "pic", screenPosition: { x: 10, y: 10 }, flowPosition: { x: 0, y: 0 } }));
    expect(menuItem("Download")).toBeTruthy();
    act(() => menuItem("View").click());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("first.png");
    act(() => document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Close"], [role="dialog"] button[aria-label="关闭"]')?.click());
    // A node without a file has nothing to view.
    act(() => captured.props!.onOpenMenu?.({ kind: "node", nodeId: "brief", screenPosition: { x: 10, y: 10 }, flowPosition: { x: 0, y: 0 } }));
    expect(menuItem("View")).toBeUndefined();
    expect(menuItem("Download")).toBeUndefined();
    expect(menuItem("Save style as Skill")).toBeUndefined();
    // An image can have its look saved as a Skill.
    act(() => captured.props!.onOpenMenu?.({ kind: "node", nodeId: "pic", screenPosition: { x: 10, y: 10 }, flowPosition: { x: 0, y: 0 } }));
    act(() => menuItem("Save style as Skill").click());
    expect(saveStyle).toHaveBeenCalledOnce();
  });

  it("opens a text node full size, where typing edits the node as one change", async () => {
    act(() => node("brief").querySelector<HTMLButtonElement>('button[aria-label="Expand text"]')!.click());
    const field = document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!;
    expect(field.value).toBe("A knight");
    type(field, "A knight who guards the bridge");
    type(field, "A knight who guards the bridge.");
    await flush();
    expect(sent).toEqual([[{ op: "update-node", id: "brief", patch: { data: { text: "A knight who guards the bridge" } } }, { op: "update-node", id: "brief", patch: { data: { text: "A knight who guards the bridge." } } }]]);
    act(() => document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Back to canvas"]')!.click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("runs a selected file's media tools, putting what they make beside it", async () => {
    act(() => event({ boardId: "main", from: "1", revision: "2", ops: [
      { op: "add-node", node: { id: "pic", type: "asset", position: { x: 0, y: 1400 }, data: { assetId: "first", mediaType: "image" } } },
      { op: "add-node", node: { id: "voice", type: "asset", position: { x: 0, y: 2400 }, data: { assetId: "speech", mediaType: "audio" } } },
    ] }));
    detail = { ...detail, revision: "2" };
    await flush();
    expect(captured.media).toBeUndefined();
    select("pic");
    expect(captured.media).toMatchObject({ mediaType: "image", imageCount: 1, isGif: false, canRemoveBackground: true, formOpen: false });
    // Removing the background adds a node that reads the picture, with the only model that can.
    act(() => captured.media!.onOpen("remove-image-background"));
    await flush();
    expect(sent[0]).toEqual([{ op: "add-node", node: expect.objectContaining({ type: "image", data: expect.objectContaining({ backgroundRemoval: true, prompt: "", model: { provider: "studio", id: "cutout" }, images: [{ type: "node", nodeId: "pic" }] }) }) }]);
    // A grid's pieces land as one change, side by side in open space beside the picture.
    const cutout = sent[0]![0]!.op === "add-node" ? sent[0]![0]!.node.id : "";
    act(() => captured.props!.onNodesChange?.([{ type: "select", id: cutout, selected: false }, { type: "select", id: "pic", selected: true }]));
    await act(async () => captured.media!.onOpen("split-image-grid", { columns: 2, rows: 1 }));
    await flush();
    expect(mediaRuns).toEqual([{ boardId: "main", operation: "split-image-grid", assetIds: ["first"], options: { columns: 2, rows: 1, format: "png" } }]);
    const [left, right] = sent[1]!.map((op) => op.op === "add-node" ? op.node : undefined);
    expect([left?.data, right?.data]).toEqual([{ assetId: "left", mediaType: "image" }, { assetId: "right", mediaType: "image" }]);
    expect(left!.position.x).toBeGreaterThan(440);
    expect(right!.position).toEqual({ x: left!.position.x + 480, y: left!.position.y });
    // An audio file's transcript goes in a text node.
    act(() => captured.props!.onNodesChange?.([...flowNodes().filter((node) => node.selected).map((node) => ({ type: "select" as const, id: node.id, selected: false })), { type: "select", id: "voice", selected: true }]));
    expect(captured.media).toMatchObject({ mediaType: "audio" });
    await act(async () => captured.media!.onOpen("transcribe-audio"));
    await flush();
    expect(mediaRuns.at(-1)).toMatchObject({ operation: "transcribe-audio", assetIds: ["speech"] });
    expect(sent[2]).toEqual([{ op: "add-node", node: expect.objectContaining({ type: "text", data: expect.objectContaining({ text: "Hold the bridge." }) }) }]);
  });

  it("leaves a copy where Option-dragged nodes started, only when they moved", async () => {
    const drag = (to: { x: number; y: number }) => {
      const brief = flowNodes().find((candidate) => candidate.id === "brief")!;
      act(() => captured.props!.onNodeDragStart?.({ altKey: true } as never, brief, [brief]));
      expect(flowNodes()).toHaveLength(5);
      act(() => captured.props!.onNodesChange?.([{ type: "position", id: "brief", position: to, dragging: true }]));
      act(() => captured.props!.onNodeDragStop?.({} as never, brief, [flowNodes().find((candidate) => candidate.id === "brief")!]));
    };
    drag({ x: 0, y: 0 });
    await flush();
    expect(sent).toEqual([]);
    expect(flowNodes()).toHaveLength(4);
    drag({ x: 0, y: -300 });
    await flush();
    // One change: the original moved, and a copy where it was.
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual(expect.arrayContaining([
      { op: "update-node", id: "brief", patch: { position: { y: -300 } } },
      expect.objectContaining({ op: "add-node", node: expect.objectContaining({ type: "text", position: { x: 0, y: 0 }, data: { text: "A knight", instruction: "" } }) }),
    ]));
    expect(sent[0]).toHaveLength(2);
    // A copy reads nothing outside what was dragged; the original keeps what it reads.
    const render = () => flowNodes().find((node) => node.id === "render")!;
    act(() => captured.props!.onNodeDragStart?.({ altKey: true } as never, render(), [render()]));
    act(() => captured.props!.onNodesChange?.([{ type: "position", id: "render", position: { x: 1100, y: 900 }, dragging: true }]));
    act(() => captured.props!.onNodeDragStop?.({} as never, render(), [render()]));
    await flush();
    const left = sent[1]!.find((op) => op.op === "add-node");
    expect(left).toMatchObject({ node: { type: "image", position: { x: 1100, y: 0 }, data: { prompt: "Knight" } } });
    expect(left?.op === "add-node" && left.node.data).not.toHaveProperty("promptSource");
    expect(render().data.node.data).toMatchObject({ promptSource: { type: "node", nodeId: "brief" } });
    // One undo takes the drag back: the copy goes and the original returns.
    act(() => { container.querySelector<HTMLElement>(".canvas-surface")!.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, ctrlKey: true, bubbles: true })); });
    expect(flowNodes()).toHaveLength(5);
    expect(render().position).toEqual({ x: 1100, y: 0 });
  });

  it("waits for a drag's drop before undoing, unless the dragged node is deleted", async () => {
    const shown = (id: string) => flowNodes().find((node) => node.id === id);
    const undo = () => act(() => { container.querySelector<HTMLElement>(".canvas-surface")!.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, ctrlKey: true, bubbles: true })); });
    // An earlier change, to undo.
    act(() => captured.props!.onNodesChange?.([{ type: "position", id: "notes", position: { x: 700, y: 300 }, dragging: true }]));
    act(() => captured.props!.onNodeDragStop?.({} as never, shown("notes")!, [shown("notes")!]));
    await flush();
    act(() => captured.props!.onNodeDragStart?.({ altKey: false } as never, shown("brief")!, [shown("brief")!]));
    act(() => captured.props!.onNodesChange?.([{ type: "position", id: "brief", position: { x: 0, y: -300 }, dragging: true }]));
    undo();
    expect(shown("notes")!.position).toEqual({ x: 700, y: 300 });
    // Deleting the dragged node ends its drag, with no drop.
    act(() => captured.props!.onDelete!({ nodes: [shown("brief")!], edges: [] }));
    await flush();
    expect(shown("brief")).toBeUndefined();
    undo();
    expect(shown("brief")!.position).toEqual({ x: 0, y: 0 });
    undo();
    expect(shown("notes")!.position).toEqual({ x: 700, y: 0 });
  });

  it("puts Option-dragged nodes back when the board has no room for their copies", async () => {
    const ops: CanvasOp[] = Array.from({ length: MAX_ASSET_CANVAS_NODES - nodes.length }, (_, index) => ({ op: "add-node", node: { id: `extra-${index}`, type: "text", position: { x: 0, y: 3000 }, data: { text: "", instruction: "" } } }));
    act(() => event({ boardId: "main", from: detail.revision, revision: "9", ops }));
    detail = { ...detail, revision: "9" };
    await flush();
    const brief = () => flowNodes().find((node) => node.id === "brief")!;
    act(() => captured.props!.onNodeDragStart?.({ altKey: true } as never, brief(), [brief()]));
    act(() => captured.props!.onNodesChange?.([{ type: "position", id: "brief", position: { x: 0, y: -300 }, dragging: true }]));
    act(() => captured.props!.onNodeDragStop?.({} as never, brief(), [brief()]));
    await flush();
    expect(sent).toEqual([]);
    expect(brief().position).toEqual({ x: 0, y: 0 });
    expect(flowNodes()).toHaveLength(MAX_ASSET_CANVAS_NODES);
    expect(document.body.textContent).toContain("A canvas can contain at most 2,000 nodes.");
  });

  it("writes where the board was moved to once it stops, or at once when the board is saved", async () => {
    act(() => captured.props!.onMoveEnd!(new MouseEvent("mouseup"), { x: 10, y: 20, zoom: 1 }));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(views).toEqual([{ x: 10, y: 20, zoom: 1 }]);
    // Closing the window saves at once, without waiting for the moment after the board stops.
    act(() => captured.props!.onMoveEnd!(new MouseEvent("mouseup"), { x: 30, y: 40, zoom: 0.5 }));
    await act(async () => saveBoard!());
    expect(views).toEqual([{ x: 10, y: 20, zoom: 1 }, { x: 30, y: 40, zoom: 0.5 }]);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(views).toHaveLength(2);
  });

  it("adds a generation node with the default model", async () => {
    act(() => captured.props!.onOpenMenu?.({ kind: "add", screenPosition: { x: 10, y: 10 }, flowPosition: { x: 40, y: 1200 } }));
    act(() => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) => item.textContent === "Image")!.click());
    await flush();
    expect(sent[0]).toEqual([{ op: "add-node", node: expect.objectContaining({ type: "image", position: { x: 40, y: 1200 }, data: expect.objectContaining({ model: { provider: "studio", id: "painter" }, params: { resolution: "1K", aspectRatio: "1:1" } }) }) }]);
  });
});

describe("a node's form opening", () => {
  const box = (left: number, top: number, width: number, height: number) => new DOMRect(left, top, width, height);
  const surface = box(0, 0, 1000, 800), toolbar = box(400, 740, 200, 44);
  it("pans up past the toolbar, or the board's edge, only as far as needed", () => {
    expect(formOffset(box(450, 600, 300, 200), surface, toolbar)).toEqual({ x: 0, y: -76 });
    expect(formOffset(box(40, 600, 300, 200), surface, toolbar)).toEqual({ x: 0, y: -16 });
    expect(formOffset(box(100, 300, 300, 200), surface, toolbar)).toEqual({ x: 0, y: 0 });
  });
  it("keeps the top of a form taller than the board in view, and pans in from the side", () => {
    expect(formOffset(box(100, 100, 300, 900), surface)).toEqual({ x: 0, y: -84 });
    expect(formOffset(box(900, 100, 300, 200), surface)).toEqual({ x: -216, y: 0 });
  });
});

function node(id: string): HTMLElement {
  return container.querySelector<HTMLElement>(`[data-id="${id}"]`)!;
}

function menuItem(label: string): HTMLButtonElement {
  return [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) => item.textContent?.startsWith(label))!;
}

function select(id: string): void {
  act(() => captured.props!.onNodesChange?.([{ type: "select", id, selected: true }]));
}

/** Types into a controlled field, as a person would. */
function type(field: HTMLTextAreaElement, value: string): void {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
