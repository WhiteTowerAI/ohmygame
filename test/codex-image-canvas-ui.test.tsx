// @vitest-environment happy-dom
import path from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ReactFlowProvider, type Node } from "@xyflow/react";
import { afterEach, expect, it, vi } from "vitest";
import { CODEX_IMAGE_MODEL } from "../src/daemon/agent-runtimes/codex-image-provider.js";
import { createAssetGenerationNode } from "../src/shared/asset-canvas.js";
import type { AssetCanvasNode, ProjectState } from "../src/shared/contracts.js";
import type { CanvasOp } from "../src/shared/canvas-core/ops.js";
import type { EditorCanvas } from "../src/renderer/editor-canvas.js";
import type { CanvasDocuments } from "../src/renderer/canvas-document-node.js";
import { t } from "../src/renderer/i18n.js";

type CanvasProps = Parameters<typeof EditorCanvas<Node>>[0];
let canvasProps: CanvasProps;
let catalogModel = CODEX_IMAGE_MODEL;
// The node starts on another model, so picking the one under test is a change.
const OTHER_MODEL = { ...CODEX_IMAGE_MODEL, provider: "other", id: "other", name: "Other image" };
vi.doMock(path.resolve("src/renderer/editor-canvas.tsx"), async (original) => ({
  ...(await original<typeof import("../src/renderer/editor-canvas.js")>()),
  EditorCanvas: (props: CanvasProps) => {
    canvasProps = props;
    return (
      <ReactFlowProvider>
        {props.nodes.map((node) => {
          const Component = props.nodeTypes![node.type!];
          return (
            <Component
              key={node.id}
              {...node}
              type={node.type!}
              selected
              dragging={false}
              draggable
              selectable
              deletable
              zIndex={0}
              isConnectable
              positionAbsoluteX={0}
              positionAbsoluteY={0}
            />
          );
        })}
      </ReactFlowProvider>
    );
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
  listImageModelCatalog: async () => ({
    models: [OTHER_MODEL, catalogModel],
    providers: [],
  }),
  listAudioModelCatalog: async () => ({ models: [], providers: [] }),
  listVideoModelCatalog: async () => ({ models: [], providers: [] }),
  listModel3DCatalog: async () => ({ models: [], providers: [] }),
  listModel3DOperations: async () => [],
  getProjectPluginCanvas: async () => ({ nodes: [] }),
  getProjectCover: async () => new Blob(["cover"]),
  getProjectCoverState: async () => ({ mode: "manual" }),
}));
// The board as the daemon has it, and the changes the editor sends.
let board: AssetCanvasNode[] = [];
const sent: CanvasOp[][] = [];
vi.doMock(path.resolve("src/renderer/canvas-api.ts"), async (original) => ({
  ...(await original<typeof import("../src/renderer/canvas-api.js")>()),
  getCanvasBoard: async (_project: string, _board: string, known?: string) => known ? undefined : {
    revision: "1",
    board: { id: "board", version: 2, viewport: { width: 1280, height: 720 }, nodes: board, edges: [], editorLayout: { version: 1, nodes: {}, viewport: { x: 0, y: 0, zoom: 1 }, view: "canvas" } },
  },
  sendCanvasOps: async (_project: string, _board: string, ops: CanvasOp[]) => { sent.push(ops); return { from: String(sent.length), revision: String(sent.length + 1) }; },
  listCanvasJobs: async () => [],
  getCanvasBoardVersions: async () => ({}),
}));
vi.doMock(path.resolve("src/renderer/canvas-sync.ts"), () => ({
  followCanvasOps: () => () => {},
  followCanvasChanges: () => () => {},
}));
const { CanvasBoardEditorV2 } =
  await import("../src/renderer/canvas-editor-v2.js");
const { ToastProvider } = await import("../src/renderer/ui/index.js");
const { CanvasTableStorage } =
  await import("../src/renderer/canvas-table-storage.js");
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([
  CODEX_IMAGE_MODEL,
  { ...CODEX_IMAGE_MODEL, provider: "plugin.ohmygame.comfyui.comfyui", id: "workflow", name: "Saved workflow", providerName: "ComfyUI", protocol: "plugin" as const },
])("selects $name without replacing saved dimensions and hides its dimension controls", async model => {
  catalogModel = model;
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  sent.length = 0;
  const node = createAssetGenerationNode("image", { x: 0, y: 0 });
  if (node.type !== "image") throw new Error("Expected image node");
  node.data.prompt = "Combine the references";
  node.data.model = { provider: OTHER_MODEL.provider, id: OTHER_MODEL.id };
  node.data.params.resolution = "4K";
  node.data.params.aspectRatio = "16:9";
  board = [node];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <ToastProvider><CanvasBoardEditorV2
        project={{ id: "codex", type: "asset-canvas" } as ProjectState}
        boardId="board"
        documents={{ documents: [] } as unknown as CanvasDocuments}
        tables={{
          storage: new CanvasTableStorage("codex"),
          open: vi.fn(),
          add: vi.fn(),
        }}
        assets={[]}
      /></ToastProvider>,
    ),
  );
  await act(async () =>
    canvasProps.onNodesChange!([
      { type: "select", id: node.id, selected: true },
    ]),
  );
  const picker = host.querySelector<HTMLButtonElement>(
    `button[aria-label^="${t("assetCanvas.imageModel")}:"]`,
  )!;
  await act(async () => picker.click());
  const option = [
    ...document.querySelectorAll<HTMLButtonElement>('button[role="option"]'),
  ].find((button) => button.textContent?.includes(model.name))!;
  expect(option).toBeTruthy();
  await act(async () => option.click());
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  // Only the model changes; the node keeps its size for models that have one.
  expect(sent).toEqual([[{ op: "update-node", id: node.id, patch: { data: { model: { provider: model.provider, id: model.id } } } }]]);
  expect(
    host.querySelector(
      `button[aria-label^="${t("assetCanvas.imageAspect")}:"]`,
    ),
  ).toBeNull();
  expect(
    host.querySelector(
      `button[aria-label^="${t("assetCanvas.imageResolution")}:"]`,
    ),
  ).toBeNull();
  expect(
    host.querySelector<HTMLButtonElement>('button[aria-label="Generate image"]')
      ?.disabled,
  ).toBe(false);
});
