// @vitest-environment happy-dom
import path from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Edge, Node } from "@xyflow/react";
import type { EditorCanvas } from "../src/renderer/editor-canvas.js";
import type { AssetCanvasNode, ProjectState } from "../src/shared/contracts.js";
import type { CanvasOp } from "../src/shared/canvas-core/ops.js";
import type { CanvasBoardDetail, CanvasOpsEvent } from "../src/shared/canvas-workspace.js";

type CanvasProps = Parameters<typeof EditorCanvas<Node>>[0];
const captured = { props: undefined as CanvasProps | undefined };
vi.doMock(path.resolve("src/renderer/editor-canvas.tsx"), async (original) => ({
  ...(await original<typeof import("../src/renderer/editor-canvas.js")>()),
  EditorCanvas: (props: CanvasProps) => { captured.props = props; return <div className="react-flow" />; },
}));
const sent: CanvasOp[][] = [];
let detail: CanvasBoardDetail;
vi.doMock(path.resolve("src/renderer/canvas-api.ts"), async (original) => ({
  ...(await original<typeof import("../src/renderer/canvas-api.js")>()),
  getCanvasBoard: async (_project: string, _board: string, known?: string) => known === detail.revision ? undefined : structuredClone(detail),
  sendCanvasOps: async (_project: string, _board: string, ops: CanvasOp[]) => { sent.push(ops); const from = detail.revision; detail = { ...detail, revision: String(Number(from) + 1) }; return { from, revision: detail.revision }; },
  saveCanvasBoardView: async () => {},
}));
let event: (event: CanvasOpsEvent) => void = () => {};
vi.doMock(path.resolve("src/renderer/canvas-sync.ts"), () => ({
  followCanvasOps: (_project: string, listener: typeof event) => { event = listener; return () => {}; },
  followCanvasChanges: () => () => {},
}));

const { CanvasBoardEditorV2 } = await import("../src/renderer/canvas-editor-v2.js");

const nodes: AssetCanvasNode[] = [
  { id: "brief", type: "text", position: { x: 0, y: 0 }, width: 300, height: 190, data: { text: "A knight", instruction: "" } },
  { id: "notes", type: "text", position: { x: 700, y: 0 }, width: 300, height: 190, data: { text: "", instruction: "", references: [{ type: "node", nodeId: "brief" }] } },
  // A group listed after what it holds is still drawn behind it.
  { id: "hero", type: "group", position: { x: 0, y: 400 }, width: 600, height: 400, data: { name: "Hero" } },
];
const project = { id: "p1", type: "asset-canvas" } as ProjectState;
let root: ReturnType<typeof createRoot>, container: HTMLDivElement;
const flowNodes = () => captured.props!.nodes;
const flush = async () => { await act(async () => { await vi.runAllTimersAsync(); }); };

describe("the new canvas editor", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    sent.length = 0;
    detail = { revision: "1", board: { id: "main", version: 2, viewport: { width: 1280, height: 720 }, nodes: structuredClone(nodes), edges: [], editorLayout: { version: 1, nodes: {}, viewport: { x: 0, y: 0, zoom: 1 }, view: "canvas" } } };
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => { root.render(<CanvasBoardEditorV2 project={project} boardId="main" assets={[]} />); });
    await flush();
  });
  afterEach(() => { act(() => root.unmount()); container.remove(); vi.useRealTimers(); });

  it("draws the board from its nodes, groups first, with a line for what each node reads", () => {
    expect(flowNodes().map((node) => node.id)).toEqual(["brief", "notes", "hero"]);
    expect(captured.props!.edges!.map((edge: Edge) => [edge.source, edge.target])).toEqual([["brief", "notes"]]);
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
    expect(flowNodes().map((node) => [node.id, node.parentId])).toEqual([["hero", undefined], ["brief", "hero"], ["notes", undefined]]);
    act(() => { container.querySelector<HTMLElement>(".canvas-surface")!.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, ctrlKey: true, bubbles: true })); });
    await flush();
    expect(sent[1]).toEqual([{ op: "update-node", id: "brief", patch: { position: { x: 0, y: 0 }, parentId: null } }]);
  });

  it("removes a node with what reads it, and connects one node to another", async () => {
    act(() => captured.props!.onDelete?.({ nodes: [flowNodes()[0]!], edges: captured.props!.edges! }));
    await flush();
    expect(sent[0]).toEqual(expect.arrayContaining([{ op: "remove-node", id: "brief" }, { op: "update-node", id: "notes", patch: { data: { references: [] } } }]));
    expect(sent[0]).toHaveLength(2);
    expect(captured.props!.isValidConnection?.({ source: "notes", target: "hero", sourceHandle: null, targetHandle: null })).toBe(false);
    act(() => captured.props!.onConnect?.({ source: "notes", target: "notes", sourceHandle: null, targetHandle: null }));
    await flush();
    expect(sent).toHaveLength(1);
  });

  it("shows what the agent or another window changes as it happens", async () => {
    act(() => event({ boardId: "main", from: "1", revision: "2", ops: [{ op: "add-node", node: { id: "idea", type: "text", position: { x: 0, y: 900 }, data: { text: "From the agent", instruction: "" } } }] }));
    expect(flowNodes().map((node) => node.id)).toContain("idea");
    expect(sent).toEqual([]);
  });
});
