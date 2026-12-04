// @vitest-environment happy-dom
import path from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Node } from "@xyflow/react";
import { ReactFlowProvider } from "@xyflow/react";
import type { EditorCanvas } from "../src/renderer/editor-canvas.js";
import type { Model3DOptions, ModelRef, ProjectState } from "../src/shared/contracts.js";
import { createAssetCanvasDocument } from "../src/shared/asset-canvas.js";
import { applyCanvasOps, type CanvasOp } from "../src/shared/canvas-core/ops.js";
import type { CanvasBoardDetail, CanvasOpsEvent, CanvasSyncScope, CanvasWorkspaceDetail } from "../src/shared/canvas-workspace.js";
import type { CanvasDocumentDetail } from "../src/shared/canvas-document.js";
import { createCanvasTable, type CanvasTableDetail } from "../src/shared/canvas-table.js";
import { desktopSave } from "../src/renderer/desktop-save.js";
import { MODEL_3D_MODELS } from "../src/shared/generation-config.js";
import { MODEL3D_CONNECTION_ID, tripoActions } from "../src/shared/model3d-operations.js";
import type { CanvasDocuments } from "../src/renderer/canvas-document-node.js";

type FlowNode = Node<{ node: import("../src/shared/contracts.js").AssetCanvasNode }>;
type CanvasProps = Parameters<typeof EditorCanvas<FlowNode>>[0];
const captured = { props: undefined as CanvasProps | undefined };
let canvasChanged: (event: CanvasSyncScope[] | CanvasOpsEvent) => void;
const changed = (scope: CanvasSyncScope) => act(async () => canvasChanged([scope]));
/** The board's nodes as the editor shows them. */
const shown = () => captured.props!.nodes.map((node) => node.data.node);
/** The moves the first node, an animation, plays. */
const actionIds = () => (shown()[0]!.data as { actionIds?: unknown[] }).actionIds;
const api = {
  model3DCatalog: vi.fn(),
  model3DOperations: vi.fn(),
  animationActions: vi.fn(),
  balance: vi.fn(),
  getBoard: vi.fn<(projectId: string, boardId: string, known?: string) => Promise<CanvasBoardDetail | undefined>>(),
  getWorkspace: vi.fn<() => Promise<CanvasWorkspaceDetail>>(),
  getTable: vi.fn<(projectId: string, tableId: string) => Promise<CanvasTableDetail>>(),
  saveDocument: vi.fn<(projectId: string, detail: CanvasDocumentDetail, id?: string) => Promise<CanvasDocumentDetail>>(),
  sendOps: vi.fn<(projectId: string, boardId: string, ops: CanvasOp[]) => Promise<{ from: string; revision: string }>>(),
};
vi.doMock(path.resolve("src/renderer/editor-canvas.tsx"), async (original) => ({
  ...(await original<typeof import("../src/renderer/editor-canvas.js")>()),
  EditorCanvas: (props: CanvasProps) => {
    captured.props = props;
    return <ReactFlowProvider>{props.nodes.filter((node) => node.type === "animate-3d").map((node) => {
      const Component = props.nodeTypes![node.type!];
      return <Component key={node.id} {...node} type={node.type!} selected={Boolean(node.selected)} dragging={false} draggable selectable deletable zIndex={0} isConnectable positionAbsoluteX={node.position.x} positionAbsoluteY={node.position.y} />;
    })}</ReactFlowProvider>;
  },
}));
vi.doMock(
  path.resolve("src/renderer/model-selector.tsx"),
  async (original) => ({
    ...(await original<typeof import("../src/renderer/model-selector.js")>()),
    useAgentModels: () => ({ models: [], status: "ready" }),
  }),
);
vi.doMock(path.resolve("src/renderer/api.ts"), async (original) => ({
  ...(await original<typeof import("../src/renderer/api.js")>()),
  streamSnapshots: async (_path: string, _signal: AbortSignal, notify: typeof canvasChanged) => { canvasChanged = notify; },
  listImageModelCatalog: async () => ({ models: [], providers: [] }),
  listVideoModelCatalog: async () => ({ models: [], providers: [] }),
  listAudioModelCatalog: async () => ({ models: [], providers: [] }),
  listModel3DCatalog: api.model3DCatalog,
  listModel3DOperations: api.model3DOperations,
  listModel3DAnimations: api.animationActions,
  model3DBalance: api.balance,
  getProjectPluginCanvas: async () => ({ nodes: [] }),
  // The project has a cover, so the board doesn't make one.
  getProjectCover: async () => new Blob(["cover"]),
  getProjectCoverState: async () => ({ mode: "manual" }),
  listPlayablePresets: async () => ({ presets: [] }),
  listPlayableThumbnails: async () => ({}),
  getPlayableValidation: async () => ({ issues: [] }),
  getWorkspaceFile: async (_projectId: string, file: string) => ({
    path: file,
    content: `Source of ${file}`,
    truncated: false,
  }),
}));
vi.doMock(path.resolve("src/renderer/canvas-api.ts"), async (original) => ({
  ...(await original<typeof import("../src/renderer/canvas-api.js")>()),
  getCanvasBoard: api.getBoard,
  getCanvasWorkspace: api.getWorkspace,
  getCanvasTable: api.getTable,
  saveCanvasDocument: api.saveDocument,
  sendCanvasOps: api.sendOps,
  saveCanvasBoardView: async () => undefined,
  getCanvasBoardVersions: async () => ({}),
  listCanvasJobs: async () => [],
}));

// The documents the workspace gives the board, which a document node edits.
let editorDocuments: CanvasDocuments | undefined;
vi.doMock(path.resolve("src/renderer/canvas-editor-v2.tsx"), async (original) => {
  const actual = await original<typeof import("../src/renderer/canvas-editor-v2.js")>();
  return { ...actual, CanvasBoardEditorV2: (props: Parameters<typeof actual.CanvasBoardEditorV2>[0]) => { editorDocuments = props.documents; return <actual.CanvasBoardEditorV2 {...props} />; } };
});
const { CanvasTableStorage } =
  await import("../src/renderer/canvas-table-storage.js");
const { CanvasBoardEditorV2 } =
  await import("../src/renderer/canvas-editor-v2.js");
const { CanvasWorkspace } = await import("../src/renderer/canvas-workspace.js");
const { ToastProvider } = await import("../src/renderer/ui/index.js");
const { useCanvasDocuments } = await import("../src/renderer/use-canvas-documents.js");
let currentDocs: ReturnType<typeof useCanvasDocuments>;
function DocumentHarness() { currentDocs = useCanvasDocuments("p"); return null; }
const { useCanvasTables } = await import("../src/renderer/use-canvas-tables.js");
let currentTables: ReturnType<typeof useCanvasTables>;
function TableHarness() { const docs = useCanvasDocuments("p"); currentTables = useCanvasTables("p", docs.workspace); return null; }

let boardDisk: CanvasBoardDetail;
let workspaceDisk: CanvasWorkspaceDetail;
let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  captured.props = undefined;
  api.model3DCatalog.mockResolvedValue({ models: [], providers: [] });
  api.model3DOperations.mockResolvedValue([]);
  api.animationActions.mockResolvedValue([{ id: 0, name: "Idle", category: "Daily", subCategory: "Idle" }]);
  api.balance.mockResolvedValue({ balance: 123 });
  const canvas = createAssetCanvasDocument();
  canvas.nodes = [
    {
      id: "n",
      type: "text",
      title: "Original",
      position: { x: 0, y: 0 },
      data: { text: "Rules", instruction: "" },
    },
  ];
  canvas.editorLayout.nodes.n = { x: 0, y: 0 };
  boardDisk = { board: { ...canvas, id: "b" }, revision: "1" };
  workspaceDisk = { version: 1, boards: [{ id: "b", name: "Board" }], documents: [{ id: "rules", title: "Rules", markdown: "Original", revision: "initial", source: "canvas/documents/rules.md", main: false }], assets: [] };
  api.getBoard.mockImplementation(async (_projectId, _boardId, known) => known === boardDisk.revision ? undefined : structuredClone(boardDisk));
  api.getWorkspace.mockImplementation(async () => structuredClone(workspaceDisk));
  api.saveDocument.mockImplementation(async (_id, detail) => ({ ...detail, revision: "saved-document" }));
  // The daemon applies each change to the board in turn.
  api.sendOps.mockImplementation(async (_projectId, _boardId, ops) => {
    const from = boardDisk.revision, { editorLayout, ...content } = boardDisk.board;
    boardDisk = { board: { ...applyCanvasOps(content, ops).board, editorLayout }, revision: String(Number(from) + 1) };
    return { from, revision: boardDisk.revision };
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => { root.unmount(); desktopSave.cancel(); });
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const workspace = () => <ToastProvider><CanvasWorkspace project={{ id: "p", type: "asset-canvas" } as ProjectState} /></ToastProvider>;

it("saves the board through the desktop handshake, and reads nothing on disk while closing", async () => {
  await act(async () => root.render(workspace()));
  expect(shown()[0]?.title).toBe("Original");
  await move("n");
  await act(async () => desktopSave.prepare());
  expect(boardDisk.board.nodes[0]!.position).toEqual({ x: 400, y: 400 });
  const reads = api.getBoard.mock.calls.length, workspaces = api.getWorkspace.mock.calls.length;
  await changed("board");
  await changed("workspace");
  await advance(6000);
  expect(api.getBoard).toHaveBeenCalledTimes(reads);
  expect(api.getWorkspace).toHaveBeenCalledTimes(workspaces);
  await act(async () => desktopSave.cancel("Try again"));
  await changed("board");
  expect(api.getBoard.mock.calls.length).toBeGreaterThan(reads);
});

it("pauses Canvas reads while the window is hidden and reads as soon as it returns", async () => {
  await act(async () => root.render(workspace()));
  await advance(400);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  const reads = api.getBoard.mock.calls.length, workspaces = api.getWorkspace.mock.calls.length;
  await changed("board");
  await changed("workspace");
  await advance(60_000);
  expect(api.getBoard).toHaveBeenCalledTimes(reads);
  expect(api.getWorkspace).toHaveBeenCalledTimes(workspaces);
  hidden.mockReturnValue(false);
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  await advance(0);
  expect(api.getBoard.mock.calls.length).toBeGreaterThan(reads);
  expect(api.getWorkspace.mock.calls.length).toBeGreaterThan(workspaces);
  hidden.mockRestore();
});

it("recovers a draft on a hidden window's first load, then waits until visible", async () => {
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  try {
    const original = { id: "rules", title: "Rules", markdown: "Original" };
    localStorage.setItem("canvas-documents:p", JSON.stringify([{ base: { document: original, revision: "initial" }, local: { ...original, markdown: "Offline draft" } }]));
    workspaceDisk.documents[0]!.markdown = "External rewrite";
    await act(async () => root.render(<DocumentHarness />));
    expect(currentDocs.conflict?.local.markdown).toBe("Offline draft");
    expect(currentDocs.conflict?.remote.document.markdown).toBe("External rewrite");
    await changed("workspace");
    await advance(60_000);
    expect(api.getWorkspace).toHaveBeenCalledTimes(1);
  } finally { hidden.mockRestore(); }
});

it("keeps the same documents state when a poll finds nothing new", async () => {
  await act(async () => root.render(<DocumentHarness />));
  await advance(0);
  const loaded = currentDocs.workspace;
  const reads = api.getWorkspace.mock.calls.length;
  await advance(59_999);
  expect(api.getWorkspace).toHaveBeenCalledTimes(reads);
  await advance(1);
  expect(api.getWorkspace.mock.calls.length).toBeGreaterThan(reads);
  expect(currentDocs.workspace).toBe(loaded);
  workspaceDisk.documents[0]!.markdown = "Changed on disk";
  await changed("workspace");
  expect(currentDocs.workspace?.documents[0]?.markdown).toBe("Changed on disk");
});

it("reads again after a batch arrives during a workspace read without overwriting a local draft", async () => {
  await act(async () => root.render(<DocumentHarness />));
  await act(async () => currentDocs.update("rules", { markdown: "Local draft" }));
  const before = structuredClone(workspaceDisk);
  let finish!: (snapshot: CanvasWorkspaceDetail) => void;
  api.getWorkspace.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await changed("workspace");
  const reads = api.getWorkspace.mock.calls.length;
  workspaceDisk.documents[0]!.title = "Final external title";
  await act(async () => {
    for (let i = 0; i < 20; i++) canvasChanged(["workspace"]);
    expect(api.getWorkspace).toHaveBeenCalledTimes(reads);
    finish(before);
  });
  expect(api.getWorkspace).toHaveBeenCalledTimes(reads + 1);
  expect(currentDocs.workspace?.documents[0]).toMatchObject({ title: "Final external title", markdown: "Local draft" });
});

it("keeps the draft while later writes update the remote choice in an open conflict", async () => {
  await act(async () => root.render(<DocumentHarness />));
  await act(async () => currentDocs.update("rules", { markdown: "Local draft" }));
  for (const revision of ["first", "latest"]) {
    Object.assign(workspaceDisk.documents[0]!, { markdown: revision, revision });
    await changed("workspace");
    expect(currentDocs.conflict?.remote.document.markdown).toBe(revision);
    expect(currentDocs.conflict?.local.markdown).toBe("Local draft");
  }
  await act(async () => currentDocs.resolve("remote"));
  expect(currentDocs.workspace?.documents[0]?.markdown).toBe("latest");
  expect(api.saveDocument).not.toHaveBeenCalled();
});

it("applies a disk notification after a pending save and merges subsequent typing", async () => {
  await act(async () => root.render(<DocumentHarness />));
  await act(async () => currentDocs.update("rules", { markdown: "Submitted" }));
  let finish!: (saved: CanvasDocumentDetail) => void;
  api.saveDocument.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await advance(600);
  const reads = api.getWorkspace.mock.calls.length;
  await changed("workspace");
  expect(api.getWorkspace).toHaveBeenCalledTimes(reads);
  Object.assign(workspaceDisk.documents[0]!, { markdown: "Submitted", title: "External title", revision: "external" });
  // The save response describes the instant before the external rename.
  await act(async () => finish({ document: { id: "rules", title: "Rules", markdown: "Submitted" }, revision: "saved" }));
  await act(async () => currentDocs.update("rules", { markdown: "More typing" }));
  expect(currentDocs.workspace?.documents[0]).toMatchObject({ title: "External title", markdown: "More typing" });
});

it("retries a failed document save even when later polls find nothing new", async () => {
  await act(async () => root.render(<DocumentHarness />));
  await advance(0);
  api.saveDocument.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await act(async () => currentDocs.update("rules", { markdown: "Edited" }));
  await advance(600);
  expect(currentDocs.error).toBe("Failed to fetch");
  await advance(3000);
  expect(currentDocs.error).toBeUndefined();
  expect(api.saveDocument).toHaveBeenLastCalledWith("p", expect.objectContaining({ document: expect.objectContaining({ markdown: "Edited" }) }), "rules", expect.anything());
});

it("waits for a slow retried save before retrying again, and stops after unmount", async () => {
  await act(async () => root.render(<DocumentHarness />));
  await advance(0);
  api.saveDocument.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await act(async () => currentDocs.update("rules", { markdown: "Edited" }));
  await advance(600);
  let settle!: (cause: Error) => void;
  api.saveDocument.mockImplementationOnce(() => new Promise((_resolve, reject) => { settle = reject; }));
  await advance(3000);
  const pending = api.saveDocument.mock.calls.length;
  await advance(15_000);
  expect(api.saveDocument).toHaveBeenCalledTimes(pending);
  await act(async () => root.unmount());
  root = createRoot(container);
  await act(async () => settle(new TypeError("Failed to fetch")));
  await advance(15_000);
  expect(api.saveDocument).toHaveBeenCalledTimes(pending);
});

it("retries a table whose re-read failed even when later polls find nothing new", async () => {
  const table = createCanvasTable("Items", "items");
  workspaceDisk.tables = [{ ...table, revision: "a", source: "canvas/tables/items.json" }];
  await act(async () => root.render(<TableHarness />));
  await advance(0);
  workspaceDisk.tables = [{ ...table, title: "External edit", revision: "b", source: "canvas/tables/items.json" }];
  api.getTable.mockRejectedValueOnce(new Error("Offline"));
  await changed("workspace");
  expect(currentTables.sessions.get("items")?.issue).toBe("Offline");
  api.getTable.mockResolvedValue({ table: { ...table, title: "External edit" }, revision: "b" });
  await advance(6000);
  expect(currentTables.sessions.get("items")?.issue).toBeUndefined();
  expect(currentTables.sessions.get("items")?.local.title).toBe("External edit");
});

it("does not claim a successful flush when a document draft has lost its workspace file", async () => {
  await act(async () => root.render(<DocumentHarness />));
  await act(async () => currentDocs.update("rules", { markdown: "Unsaved rules" }));
  workspaceDisk.documents = [];
  await act(async () => currentDocs.refresh());
  await act(async () => { await expect(currentDocs.flush()).rejects.toThrow("Restore its workspace file"); });
  expect(api.saveDocument).not.toHaveBeenCalled();
  expect(localStorage.getItem("canvas-documents:p")).toContain("Unsaved rules");
});


it("keeps a paused sync in the notice stack until a retry reconnects", async () => {
  await act(async () => root.render(workspace()));
  await advance(400);
  api.getWorkspace.mockRejectedValue(new TypeError("Failed to fetch"));
  await changed("workspace");
  const stack = container.querySelector(".canvas-notices")!;
  expect(stack.textContent).toContain("Could not read the latest changes on disk.");
  expect(stack.querySelector('[aria-label="Dismiss notice"]')).toBeNull();
  const retry = () => [...stack.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Retry sync")!;
  await act(async () => retry().click());
  expect(stack.textContent).toContain("Could not read the latest changes on disk.");
  api.getWorkspace.mockImplementation(async () => structuredClone(workspaceDisk));
  await act(async () => retry().click());
  expect(stack.textContent).not.toContain("Could not read the latest changes on disk.");
});

it("pauses sync while the board's file can't be read, keeping the board shown until a retry reads it", async () => {
  await act(async () => root.render(workspace()));
  api.getBoard.mockRejectedValue(new Error("canvas/boards/main.json: Unexpected end of JSON input"));
  await changed("board");
  const stack = container.querySelector(".canvas-notices")!;
  expect(stack.textContent).toContain("Could not read the latest changes on disk.");
  expect(stack.textContent).toContain("Unexpected end of JSON input");
  expect(shown()[0]?.title).toBe("Original");
  const retry = () => [...stack.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Retry sync")!;
  await act(async () => retry().click());
  expect(stack.textContent).toContain("Could not read the latest changes on disk.");
  boardDisk.board.nodes[0]!.title = "Fixed by hand";
  boardDisk.revision = "fixed";
  api.getBoard.mockImplementation(async (_projectId, _boardId, known) => known === boardDisk.revision ? undefined : structuredClone(boardDisk));
  await act(async () => retry().click());
  expect(stack.textContent).not.toContain("Could not read the latest changes on disk.");
  expect(shown()[0]?.title).toBe("Fixed by hand");
});

it("still saves document drafts when the board cannot save during desktop close", async () => {
  await act(async () => root.render(workspace()));
  await act(async () => editorDocuments!.update("rules", { markdown: "Latest document draft" }));
  api.sendOps.mockRejectedValueOnce(new Error("Board write failed"));
  await move("n");
  await act(async () => desktopSave.prepare());
  expect(api.saveDocument).toHaveBeenCalledWith("p", expect.objectContaining({ document: expect.objectContaining({ markdown: "Latest document draft" }) }), "rules", "0");
  // The board says the move didn't save, and shows the board as it is on disk.
  expect(document.body.textContent).toContain("Board write failed");
  expect(shown()[0]!.position).toEqual({ x: 0, y: 0 });
});

it("loads moves only when a picker opens and retries errors using legacy native connection references", async () => {
  api.model3DOperations.mockResolvedValue([{ ...MODEL_3D_MODELS[0]!, id: MODEL3D_CONNECTION_ID, name: "Meshy", operations: ["animate"] }]);
  boardDisk.board.nodes = ["first", "second"].map((id) => ({ id, type: "animate-3d", title: "Original", position: { x: 0, y: 0 },
    data: { model: { provider: "meshy", id: "meshy-7.1" }, actionIds: [0], params: { heightMeters: 1.7 } } }));
  api.animationActions.mockRejectedValueOnce(new Error("offline"));
  await openCanvas("asset-canvas");
  expect(api.animationActions).not.toHaveBeenCalled();
  await act(async () => captured.props!.onNodesChange!([{ id: "first", type: "select", selected: true }]));
  expect(api.animationActions).not.toHaveBeenCalled();
  expect(container.querySelectorAll('[aria-label="Animation provider: Meshy"]')).toHaveLength(1);
  expect(api.balance).not.toHaveBeenCalled();
  const moves = [...container.querySelectorAll("button")].find((button) => button.textContent === "1 move")!;
  await act(async () => moves.click());
  expect(api.animationActions).toHaveBeenCalledTimes(1);
  expect(api.animationActions).toHaveBeenCalledWith({ provider: "meshy", id: MODEL3D_CONNECTION_ID }, undefined);
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Could not load moves");
  const retry = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Try again")!;
  await act(async () => retry.click());
  expect(api.animationActions).toHaveBeenCalledTimes(2);
  expect(dialog.textContent).toContain("Idle");
  await act(async () => (dialog.querySelector('[aria-label="Close move picker"]') as HTMLButtonElement).click());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it.each(["v2.5-20260210", "v3.0-20260909"] as const)("shows Tripo %s preset names and preserves selection order", async (rigModel) => {
  const tripo = MODEL_3D_MODELS.find((model) => model.provider === "tripo")!;
  const options = { rigModel, rigType: "biped" as const };
  api.model3DOperations.mockResolvedValue([{ ...tripo, id: MODEL3D_CONNECTION_ID, name: "Tripo", operations: ["animate"] }]);
  api.animationActions.mockResolvedValue(tripoActions(options.rigModel, options.rigType));
  boardDisk.board.nodes = [{ id: "tripo", type: "animate-3d", title: "Original", position: { x: 0, y: 0 },
    data: { model: { provider: "tripo", id: MODEL3D_CONNECTION_ID }, actionIds: [], params: { heightMeters: 1.7, ...options } } }];
  await openCanvas("asset-canvas");
  await act(async () => captured.props!.onNodesChange!([{ id: "tripo", type: "select", selected: true }]));
  const moves = [...container.querySelectorAll("button")].find((button) => button.textContent === "0 moves")!;
  await act(async () => moves.click());
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(api.animationActions).toHaveBeenCalledWith({ provider: "tripo", id: MODEL3D_CONNECTION_ID }, options);
  expect(dialog.textContent).toContain("without visual previews");
  expect(dialog.querySelectorAll(".canvas-animation-picker-preview")).toHaveLength(0);
  const move = (name: string) => [...dialog.querySelectorAll<HTMLButtonElement>(".canvas-animation-picker-grid > button")].find((button) => button.textContent === name)!;
  await act(async () => move("Walk").click());
  await act(async () => move("Idle").click());
  expect([...dialog.querySelectorAll(".canvas-animation-picker-selected button")].map((button) => button.textContent)).toEqual(["Walk", "Idle"]);
  expect(actionIds()).toEqual(["preset:walk", "preset:idle"]);
  expect(api.balance).not.toHaveBeenCalled();
  if (rigModel === "v2.5-20260210") {
    await act(async () => (dialog.querySelector('[aria-label="Close move picker"]') as HTMLButtonElement).click());
    await act(async () => (container.querySelector('[aria-label="Rig version: Creature v2.5"]') as HTMLButtonElement).click());
    const v3 = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((button) => button.textContent === "Rig v3")!;
    expect(v3).toBeDefined();
    await act(async () => v3.click());
    expect(shown()[0]!.data).toMatchObject({ actionIds: [], params: { rigModel: "v3.0-20260909", rigType: "biped" } });
    expect(container.querySelector('[aria-label="Rig version: Rig v3"]')).not.toBeNull();
  }
});

it("keeps Meshy's previews and selection stable across catalog polling and identical connection updates", async () => {
  api.model3DOperations.mockImplementation(async () => structuredClone([{ ...MODEL_3D_MODELS[0]!, id: MODEL3D_CONNECTION_ID, name: "Meshy", operations: ["animate"] }]));
  api.model3DCatalog.mockResolvedValue({ models: [], providers: [{ provider: "cloud-hyper3d", providerName: "Hyper3D", state: "ready", cloud: { availability: "ready", userId: "user" } }] });
  api.animationActions.mockResolvedValue([{ id: 0, name: "Idle", category: "Daily", subCategory: "Idle", previewUrl: "https://cdn.test/idle.gif" }]);
  boardDisk.board.nodes = [{ id: "meshy", type: "animate-3d", title: "Original", position: { x: 0, y: 0 }, data: { actionIds: [], params: { heightMeters: 1.7 } } }];
  await openCanvas("asset-canvas");
  await act(async () => captured.props!.onNodesChange!([{ id: "meshy", type: "select", selected: true }]));
  await act(async () => [...container.querySelectorAll("button")].find((button) => button.textContent === "0 moves")!.click());
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.querySelector(".canvas-animation-picker-preview img")?.getAttribute("src")).toBe("https://cdn.test/idle.gif");
  expect(dialog.textContent).not.toContain("without visual previews");
  const preview = dialog.querySelector(".canvas-animation-picker-preview img");
  await act(async () => (dialog.querySelector(".canvas-animation-picker-grid > button") as HTMLButtonElement).click());
  expect(actionIds()).toEqual([0]);
  await advance(30_000);
  expect(api.model3DCatalog).toHaveBeenCalledTimes(2);
  expect(api.model3DOperations).toHaveBeenCalledTimes(1);
  expect(api.animationActions).toHaveBeenCalledTimes(1);
  await act(async () => window.dispatchEvent(new Event("ohmygame-models-changed")));
  expect(api.model3DOperations).toHaveBeenCalledTimes(2);
  expect(api.animationActions).toHaveBeenCalledTimes(1);
  expect(dialog.querySelector(".canvas-animation-picker-preview img")).toBe(preview);
  expect(actionIds()).toEqual([0]);
});

it("polls cloud state only while visible and signed in, without overlapping catalog requests", async () => {
  const cloudCatalog = { models: [], providers: [{ provider: "cloud-hyper3d", providerName: "Hyper3D", state: "ready", cloud: { availability: "ready", userId: "user" } }] };
  api.model3DCatalog.mockResolvedValue(cloudCatalog);
  await openCanvas("asset-canvas");
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  try {
    await advance(60_000);
    expect(api.model3DCatalog).toHaveBeenCalledTimes(1);
    let finish!: (value: typeof cloudCatalog) => void;
    api.model3DCatalog.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    visibility.mockReturnValue("visible");
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(api.model3DCatalog).toHaveBeenCalledTimes(2);
    await advance(60_000);
    expect(api.model3DCatalog).toHaveBeenCalledTimes(2);
    await act(async () => finish(cloudCatalog));
    api.model3DCatalog.mockResolvedValue({ models: [], providers: [{ ...cloudCatalog.providers[0], cloud: { availability: "sign_in_required" } }] });
    await act(async () => window.dispatchEvent(new Event("ohmygame-models-changed")));
    const calls = api.model3DCatalog.mock.calls.length;
    await advance(60_000);
    expect(api.model3DCatalog).toHaveBeenCalledTimes(calls);
  } finally {
    visibility.mockRestore();
  }
});

it("does not poll local 3D configuration without a signed-in cloud provider", async () => {
  await openCanvas("asset-canvas");
  await advance(60_000);
  expect(api.model3DCatalog).toHaveBeenCalledTimes(1);
  expect(api.model3DOperations).toHaveBeenCalledTimes(1);
  await act(async () => window.dispatchEvent(new Event("ohmygame-models-changed")));
  expect(api.model3DCatalog).toHaveBeenCalledTimes(2);
  expect(api.model3DOperations).toHaveBeenCalledTimes(2);
});

it("reloads moves for connection and rig changes, ignores stale results and keeps playback options separate", async () => {
  const tripo = { provider: "tripo", id: MODEL3D_CONNECTION_ID };
  const meshy = { provider: "meshy", id: MODEL3D_CONNECTION_ID };
  api.model3DOperations.mockResolvedValue(["tripo", "meshy"].map((provider) => ({ ...MODEL_3D_MODELS.find((model) => model.provider === provider)!, id: MODEL3D_CONNECTION_ID, operations: ["animate"] })));
  boardDisk.board.nodes = [{ id: "animation", type: "animate-3d", title: "Original", position: { x: 0, y: 0 }, data: { model: tripo, actionIds: [], params: { heightMeters: 1.7 } } }];
  let finishOld!: (value: Array<{ id: number; name: string; category: string; subCategory: string }>) => void;
  api.animationActions.mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }));
  await openCanvas("asset-canvas");
  await act(async () => captured.props!.onNodesChange!([{ id: "animation", type: "select", selected: true }]));
  await act(async () => [...container.querySelectorAll("button")].find((button) => button.textContent === "0 moves")!.click());
  const dialog = document.querySelector('[role="dialog"]')!;
  // The agent changes the node's connection and rig options.
  const change = (model: ModelRef, options?: Model3DOptions) => remote("animation", { data: { model, params: { rigModel: null, rigType: null, animateInPlace: null, ...options } } });
  const options: Model3DOptions = { rigModel: "v2.5-20260210", rigType: "quadruped" };
  await change(tripo, options);
  expect(api.animationActions).toHaveBeenCalledTimes(2);
  expect(api.animationActions).toHaveBeenLastCalledWith(tripo, options);
  await act(async () => finishOld([{ id: 99, name: "Stale move", category: "Old", subCategory: "Old" }]));
  expect(dialog.textContent).toContain("Idle");
  expect(dialog.textContent).not.toContain("Stale move");
  await change(tripo, { ...options, animateInPlace: true });
  expect(api.animationActions).toHaveBeenCalledTimes(2);
  await change(meshy);
  expect(api.animationActions).toHaveBeenCalledTimes(3);
  expect(api.animationActions).toHaveBeenLastCalledWith(meshy, undefined);
});
async function openCanvas(type: "web-game" | "asset-canvas") {
  await act(async () =>
    root.render(
      <ToastProvider><CanvasBoardEditorV2
        project={{ id: "p", type } as ProjectState}
        boardId="b"
        documents={{ documents: [] } as unknown as CanvasDocuments}
        tables={{
          storage: new CanvasTableStorage("p"),
          open: vi.fn(),
          add: vi.fn(),
        }}
        assets={[]}
      /></ToastProvider>,
    ),
  );
  expect(shown()[0]?.title).toBe("Original");
}
async function move(id: string) {
  await act(async () =>
    captured.props!.onNodesChange!([
      { id, type: "position", position: { x: 400, y: 400 }, dragging: true },
    ]),
  );
  const node = captured.props!.nodes.find((candidate) => candidate.id === id)!;
  await act(async () => captured.props!.onNodeDragStop!({} as never, node, [node]));
}
/** Changes a node as the agent or another window does. */
async function remote(id: string, patch: Record<string, unknown>) {
  const ops: CanvasOp[] = [{ op: "update-node", id, patch }];
  const { from, revision } = await api.sendOps("p", "b", ops);
  await act(async () => canvasChanged({ boardId: "b", from, revision, ops }));
}
const advance = (milliseconds: number) =>
  act(async () => vi.advanceTimersByTimeAsync(milliseconds));
