// @vitest-environment happy-dom
import path from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Node } from "@xyflow/react";
import type { EditorCanvas } from "../src/renderer/editor-canvas.js";
import type { CanvasDocuments } from "../src/renderer/canvas-document-node.js";
import type { PluginSlots } from "../src/renderer/project-plugin-contributions.js";
import type { AssetCanvasNode, ProjectState } from "../src/shared/contracts.js";
import { applyCanvasOps, type CanvasOp } from "../src/shared/canvas-core/ops.js";
import type { CanvasBoardDetail, CanvasOpsEvent } from "../src/shared/canvas-workspace.js";
import type { CanvasAssetCatalogEntry } from "../src/shared/canvas-assets.js";
import {
  createAssetCanvasDocument,
  createAssetGenerationNode,
} from "../src/shared/asset-canvas.js";
import { t } from "../src/renderer/i18n.js";

/** happy-dom lays nothing out and its observer never reports; here everything is on screen. */
class OnScreen {
  readonly #callback: IntersectionObserverCallback;
  constructor(callback: IntersectionObserverCallback) { this.#callback = callback; }
  observe(target: Element) {
    queueMicrotask(() => this.#callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver));
  }
  disconnect() {}
}

type CanvasProps = Parameters<typeof EditorCanvas<Node<{ node: AssetCanvasNode }>>>[0];
let props: CanvasProps;
let saveStyleSkill: () => void;
const getWorkspaceAsset = vi.fn(
  async (_projectId: string, filePath: string, _signal?: AbortSignal) =>
    new Blob(["media"], {
      type: assets.find((asset) => asset.path === filePath)!.contentType,
    }),
);
vi.doMock(path.resolve("src/renderer/editor-canvas.tsx"), async (original) => ({
  ...(await original<typeof import("../src/renderer/editor-canvas.js")>()),
  // Draws the image nodes' bodies, which rename in their label, as React Flow would.
  EditorCanvas: (value: CanvasProps) => {
    props = value;
    return <ReactFlowProvider>{value.nodes.filter((node) => node.type === "image").map((node) => {
      const Body = value.nodeTypes![node.type!] as React.ComponentType<{ id: string; data: unknown; selected: boolean }>;
      return <div key={node.id} className="react-flow__node" data-id={node.id}><Body id={node.id} data={node.data} selected={Boolean(node.selected)} /></div>;
    })}</ReactFlowProvider>;
  },
}));
// The board as the daemon has it; what the editor sends changes it.
let detail: CanvasBoardDetail;
let event: (event: CanvasOpsEvent) => void = () => {};
const apply = (ops: CanvasOp[]) => {
  const from = detail.revision, { editorLayout, ...content } = detail.board;
  detail = { board: { ...applyCanvasOps(content, ops).board, editorLayout }, revision: String(Number(from) + 1) };
  return { from, revision: detail.revision };
};
vi.doMock(path.resolve("src/renderer/canvas-api.ts"), async (original) => ({
  ...(await original<typeof import("../src/renderer/canvas-api.js")>()),
  getCanvasBoard: async (_project: string, _board: string, known?: string) => known === detail.revision ? undefined : structuredClone(detail),
  sendCanvasOps: async (_project: string, _board: string, ops: CanvasOp[]) => apply(ops),
  saveCanvasBoardView: async () => undefined,
  getCanvasBoardVersions: async () => ({}),
  listCanvasJobs: async () => [],
}));
vi.doMock(path.resolve("src/renderer/canvas-sync.ts"), () => ({
  followCanvasOps: (_project: string, listener: typeof event) => { event = listener; return () => {}; },
  followCanvasChanges: () => () => {},
}));
// Viewers need WebGL; these tests only follow the files.
vi.doMock(path.resolve("src/renderer/model-preview.tsx"), () => ({
  ModelPreview: ({ source }: { source: string }) => <span data-model={source} />,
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
  listImageModelCatalog: async () => ({ models: [], providers: [] }),
  listVideoModelCatalog: async () => ({ models: [], providers: [] }),
  listAudioModelCatalog: async () => ({ models: [], providers: [] }),
  listModel3DCatalog: async () => ({ models: [], providers: [] }),
  listModel3DOperations: async () => [],
  getProjectPluginCanvas: async () => ({ nodes: [] }),
  // The project has a cover, so the board doesn't make one.
  getProjectCover: async () => new Blob(["cover"]),
  getProjectCoverState: async () => ({ mode: "manual" }),
  getWorkspaceAsset,
}));
const { ReactFlowProvider } = await import("@xyflow/react");
const { CanvasBoardEditorV2 } =
  await import("../src/renderer/canvas-editor-v2.js");
const { ToastProvider } = await import("../src/renderer/ui/index.js");
const { AssetNode } = await import("../src/renderer/asset-canvas-nodes.js");
const { PluginNode } = await import("../src/renderer/canvas-plugin-node.js");
const { CanvasTableStorage } =
  await import("../src/renderer/canvas-table-storage.js");
const { CanvasAssetProvider, canvasAssetSources } =
  await import("../src/renderer/use-workspace-asset-url.js");
const { PluginSlotsContext } =
  await import("../src/renderer/project-plugin-contributions.js");
let pluginSlots: PluginSlots;
let root: ReturnType<typeof createRoot>,
  container: HTMLDivElement,
  downloads: string[];
const assets: CanvasAssetCatalogEntry[] = [
  {
    id: "image-output",
    name: "output.webp",
    path: "assets/imported/output.webp",
    mediaType: "image",
    contentType: "image/webp",
    size: 5,
    createdAt: "2026-10-23T00:00:00Z",
  },
  {
    id: "model-output",
    name: "model.glb",
    path: "assets/imported/model.glb",
    mediaType: "model",
    contentType: "model/gltf-binary",
    size: 5,
    createdAt: "2026-10-23T00:00:00Z",
  },
  {
    id: "video-output",
    name: "output.mp4",
    path: "assets/imported/output.mp4",
    mediaType: "video",
    contentType: "video/mp4",
    size: 5,
    createdAt: "2026-10-23T00:00:00Z",
  },
  {
    id: "audio-output",
    name: "output.wav",
    path: "assets/imported/output.wav",
    mediaType: "audio",
    contentType: "audio/wav",
    size: 5,
    createdAt: "2026-10-23T00:00:00Z",
  },
];

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("IntersectionObserver", OnScreen);
  localStorage.clear();
  getWorkspaceAsset.mockClear();
  downloads = [];
  pluginSlots = { commands: [], when: { values: {}, plugins: new Set() }, run: vi.fn(async () => undefined) };
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:canvas-test");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    downloads.push(this.download);
  });
  const board = createAssetCanvasDocument(),
    position = { x: 0, y: 0 };
  const model = createAssetGenerationNode("model-3d", position);
  if (model.type !== "model-3d") throw new Error("Expected a model node");
  const video = createAssetGenerationNode("video", position);
  if (video.type !== "video") throw new Error("Expected a video node");
  board.nodes = [
    ...["小猫照片", "另一只猫", undefined].map((title, index) => {
      const node = createAssetGenerationNode("image", position);
      if (node.type !== "image") throw new Error("Expected an image node");
      return {
        ...node,
        id: `image-${index}`,
        title,
        data: { ...node.data, assetId: "image-output" },
      };
    }),
    {
      ...model,
      id: "model",
      title: "骑士 v1.2.glb",
      data: { ...model.data, assetId: "model-output" },
    },
    {
      ...video,
      id: "video",
      title: "片头",
      data: {
        ...video.data,
        assetId: "video-output",
      },
    },
    {
      id: "audio",
      type: "asset",
      position,
      title: "脚步声",
      data: { assetId: "audio-output", mediaType: "audio" },
    },
  ];
  detail = { board: { ...board, id: "b" }, revision: "1" };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  saveStyleSkill = vi.fn();
  await act(async () =>
    root.render(
      <ToastProvider><PluginSlotsContext value={pluginSlots}>
        <CanvasAssetProvider assets={canvasAssetSources("download", assets)}>
          <CanvasBoardEditorV2
            project={{ id: "download", type: "web-game" } as ProjectState}
            boardId="b"
            documents={{ documents: [] } as unknown as CanvasDocuments}
            tables={{
              storage: new CanvasTableStorage("download"),
              open: vi.fn(),
              add: vi.fn(),
            }}
            assets={assets}
            onSaveStyleSkill={saveStyleSkill}
          />
        </CanvasAssetProvider>
      </PluginSlotsContext></ToastProvider>,
    ),
  );
  // What the nodes on the board loaded as they were drawn.
  getWorkspaceAsset.mockClear();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function clickNodeAction(nodeId: string, label: string): Promise<void> {
  await act(async () =>
    props.onOpenMenu({
      kind: "node",
      nodeId,
      screenPosition: { x: 0, y: 0 },
      flowPosition: { x: 0, y: 0 },
    }),
  );
  const button = [
    ...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
  ].find((item) => item.textContent === label)!;
  await act(async () => button.click());
}

async function openViewer(nodeId: string): Promise<void> {
  const target = document.createElement("button");
  target.className = "canvas-media-view-button";
  await act(async () =>
    props.onNodeClick!(
      { target } as never,
      props.nodes.find((node) => node.id === nodeId)!,
    ),
  );
}

it.each([
  ["image-0", "小猫照片.webp", "assets/imported/output.webp"],
  ["image-1", "另一只猫.webp", "assets/imported/output.webp"],
  ["image-2", "output.webp", "assets/imported/output.webp"],
  ["model", "骑士 v1.2.glb", "assets/imported/model.glb"],
  ["video", "片头.mp4", "assets/imported/output.mp4"],
])(
  "uses the same filename from the context menu and viewer for %s",
  async (nodeId, filename, source) => {
    await clickNodeAction(nodeId, t("assetCanvas.download"));
    expect(downloads).toEqual([filename]);

    await openViewer(nodeId);
    expect(
      document.getElementById("canvas-asset-viewer-title")?.textContent,
    ).toBe(filename);
    const viewerDownload = document.querySelector<HTMLButtonElement>(
      `button[aria-label="${t("assetCanvas.downloadName", { name: filename })}"]`,
    )!;
    await act(async () => viewerDownload.click());
    expect(downloads).toEqual([filename, filename]);
    expect(getWorkspaceAsset).toHaveBeenLastCalledWith("download", source);
    expect(assets.map((asset) => asset.name)).toEqual([
      "output.webp",
      "model.glb",
      "output.mp4",
      "output.wav",
    ]);
  },
);

it("uses the audio node title when downloading from its context menu", async () => {
  await clickNodeAction("audio", t("assetCanvas.download"));
  expect(downloads).toEqual(["脚步声.wav"]);
  expect(getWorkspaceAsset).toHaveBeenLastCalledWith(
    "download",
    "assets/imported/output.wav",
  );
});

it("keeps the viewed output extension when a node receives a new asset", async () => {
  await openViewer("image-0");
  const ops: CanvasOp[] = [{ op: "update-node", id: "image-0", patch: { data: { assetId: "new-image" } } }];
  const { from, revision } = apply(ops);
  await act(async () => event({ boardId: "b", from, revision, ops }));
  const filename = "小猫照片.webp";
  expect(
    document.getElementById("canvas-asset-viewer-title")?.textContent,
  ).toBe(filename);
  const download = document.querySelector<HTMLButtonElement>(
    `button[aria-label="${t("assetCanvas.downloadName", { name: filename })}"]`,
  )!;
  await act(async () => download.click());
  expect(downloads).toEqual([filename]);
  expect(getWorkspaceAsset).toHaveBeenLastCalledWith(
    "download",
    "assets/imported/output.webp",
  );
});

it("downloads the current title after renaming a node and falls back when cleared", async () => {
  for (const [title, filename] of [
    ["更新后的猫咪", "更新后的猫咪.webp"],
    ["FooBar-Cat_01", "FooBar-Cat_01.webp"],
    ["", "output.webp"],
  ]) {
    await clickNodeAction("image-0", t("common.rename"));
    const input = renameInput("image-0")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(input, title);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await openViewer("image-0");
    expect(
      document.getElementById("canvas-asset-viewer-title")?.textContent,
    ).toBe(filename);
    const download = document.querySelector<HTMLButtonElement>(
      `button[aria-label="${t("assetCanvas.downloadName", { name: filename! })}"]`,
    )!;
    await act(async () => download.click());
    expect(downloads.at(-1)).toBe(filename);
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>(
          `button[aria-label="${t("assets.closePreview")}"]`,
        )!
        .click(),
    );
  }
});

it("keeps the name when renaming is cancelled and copies the node ID", async () => {
  const title = () => props.nodes.find((item) => item.id === "image-0")!.data.node.title;
  const before = title();
  await clickNodeAction("image-0", t("common.rename"));
  const input = renameInput("image-0")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Discarded");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(title()).toBe(before);
  expect(renameInput("image-0")).toBeNull();

  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  await clickNodeAction("image-0", t("assetCanvas.copyNodeId"));
  expect(writeText).toHaveBeenCalledExactlyOnceWith("image-0");
  vi.unstubAllGlobals();
});

it("uses the visible header and leaves a name updated by another editor untouched on blur", async () => {
  const { CanvasNodeLabel } = await import("../src/renderer/canvas-node-label.js");
  const { Type } = await import("../src/renderer/icons.js");
  const finish = vi.fn();
  const draw = (title: string) => act(async () => root.render(
    <CanvasNodeLabel icon={Type} label="插件预览" details={{ title, edit() {}, rename: finish }} />,
  ));
  await draw("");
  const input = container.querySelector<HTMLInputElement>(".canvas-node-rename")!;
  expect(input.value).toBe("插件预览");
  expect(input.placeholder).toBe("插件预览");
  expect(input.getAttribute("aria-label")).toBe(t("canvasNode.renameNode", { label: "插件预览" }));
  await draw("更新后的标题");
  expect(document.activeElement).toBe(input);
  await act(async () => input.blur());
  expect(finish).toHaveBeenCalledExactlyOnceWith(undefined);

  // Deleting part of a long source name can still leave more than 200 characters.
  const long = "图".repeat(199) + "😀ab";
  await act(async () => root.render(null));
  await draw(long);
  const longInput = container.querySelector<HTMLInputElement>(".canvas-node-rename")!;
  longInput.value = long.slice(0, -1);
  await act(async () => longInput.blur());
  expect(finish).toHaveBeenLastCalledWith("图".repeat(199) + "😀");
});

const renameInput = (nodeId: string) => container.querySelector<HTMLInputElement>(`.react-flow__node[data-id="${nodeId}"] .canvas-node-rename`);
/** Draws one node's body on its own, with the files it can show. */
async function renderNode(Component: typeof AssetNode | typeof PluginNode, data: Record<string, unknown>, catalog = assets) {
  const host = document.createElement("div");
  document.body.append(host);
  const nodeRoot = createRoot(host);
  await act(async () => nodeRoot.render(
    <ReactFlowProvider>
      <CanvasAssetProvider assets={canvasAssetSources("download", catalog)}>
        <Component data={data as never} selected={false} />
      </CanvasAssetProvider>
    </ReactFlowProvider>,
  ));
  return { host, unmount: async () => { await act(async () => nodeRoot.unmount()); host.remove(); } };
}

it("downloads a node's file only once the node comes near the screen", async () => {
  const observers: IntersectionObserverCallback[] = [];
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: IntersectionObserverCallback) { observers.push(callback); }
    observe() {}
    disconnect() {}
  });
  const node = await renderNode(AssetNode, { assetId: "image-output", mediaType: "image" });
  expect(getWorkspaceAsset).not.toHaveBeenCalled();
  await act(async () => observers.at(-1)!([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver));
  expect(getWorkspaceAsset).toHaveBeenCalledExactlyOnceWith("download", "assets/imported/output.webp", expect.any(AbortSignal));
  const signal = getWorkspaceAsset.mock.calls[0]![2]!;
  expect(signal.aborted).toBe(false);
  await node.unmount();
  expect(signal.aborted).toBe(true);
});

it("waits for the person before it downloads a large 3D file", async () => {
  const large = assets.map((asset) => asset.id === "model-output" ? { ...asset, size: 100 * 1024 * 1024 } : asset);
  // An imported model is an asset node.
  const node = await renderNode(AssetNode, { assetId: "model-output", mediaType: "model" }, large);
  expect(getWorkspaceAsset).not.toHaveBeenCalled();
  expect(node.host.textContent).toContain(t("assetCanvas.largeModel", { size: "100.0 MB" }));
  const load = [...node.host.querySelectorAll("button")].find((button) => button.textContent === t("assetCanvas.loadModel"))!;
  await act(async () => load.click());
  expect(getWorkspaceAsset).toHaveBeenCalledExactlyOnceWith("download", "assets/imported/model.glb", expect.any(AbortSignal));
  await node.unmount();
});

it("waits for the person while a 3D file's size isn't known yet", async () => {
  // Just added: not in the canvas's assets yet.
  const node = await renderNode(AssetNode, { assetId: "new-model", mediaType: "model" });
  expect([...node.host.querySelectorAll("button")].map((button) => button.textContent)).toContain(t("assetCanvas.loadModel"));
  expect(getWorkspaceAsset).not.toHaveBeenCalled();
  await node.unmount();
});

it("keeps a plugin node's large 3D output waiting for the person", async () => {
  const large = assets.map((asset) => asset.id === "model-output" ? { ...asset, size: 100 * 1024 * 1024 } : asset);
  const node = await renderNode(PluginNode, { assetId: "model-output", pluginRuntime: { output: "model", sources: {} } }, large);
  expect(getWorkspaceAsset).not.toHaveBeenCalled();
  const load = [...node.host.querySelectorAll("button")].find((button) => button.textContent === t("assetCanvas.loadModel"))!;
  await act(async () => load.click());
  expect(getWorkspaceAsset).toHaveBeenCalledExactlyOnceWith("download", "assets/imported/model.glb", expect.any(AbortSignal));
  await node.unmount();
});

// Both menu changes must survive: grouped built-in actions and plugin node commands.
it("runs a plugin action for the selected node alongside grouped copy and download actions", async () => {
  const command = {
    id: "test/media:inspect",
    plugin: "test/media",
    title: "Inspect image",
    slots: [{ slot: "canvas.node" }],
    run: { native: "inspect", input: "node" },
  };
  pluginSlots.commands = [command];
  await act(async () => props.onOpenMenu({
    kind: "node", nodeId: "image-0",
    screenPosition: { x: 0, y: 0 }, flowPosition: { x: 0, y: 0 },
  }));
  const items = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
  const copy = items.find((item) => item.querySelector("span")?.textContent === t("assetCanvas.copyNode"))!;
  expect(copy.querySelector("kbd")?.textContent).toBeTruthy();
  expect(items.some((item) => item.textContent === t("assetCanvas.download"))).toBe(true);
  const action = items.find((item) => item.textContent === command.title)!;
  expect(action.previousElementSibling?.getAttribute("role")).toBe("separator");
  expect(action.nextElementSibling?.getAttribute("role")).toBe("separator");
  expect(action.nextElementSibling?.nextElementSibling?.textContent).toContain(t("common.delete"));
  await act(async () => action.click());
  expect(pluginSlots.run).toHaveBeenCalledExactlyOnceWith(command, {
    input: { boardId: "b", nodeId: "image-0", nodeType: "image", assetId: "image-output" },
  });
  expect(document.querySelector('[role="menu"]')).toBeNull();
});

it("saves an image's style as a Skill from its menu, and offers it for images only", async () => {
  await clickNodeAction("image-0", t("skillRequest.styleLabel"));
  expect(saveStyleSkill).toHaveBeenCalledOnce();
  await act(async () => props.onOpenMenu({
    kind: "node", nodeId: "audio",
    screenPosition: { x: 0, y: 0 }, flowPosition: { x: 0, y: 0 },
  }));
  expect([...document.querySelectorAll('[role="menuitem"]')].some((item) => item.textContent === t("skillRequest.styleLabel"))).toBe(false);
});
