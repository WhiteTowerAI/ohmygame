// @vitest-environment happy-dom
import path from "node:path";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { Node } from "@xyflow/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MODELS_CHANGED_EVENT } from "../src/renderer/model-settings-events.js";
import type { EditorCanvas } from "../src/renderer/editor-canvas.js";
import type { CanvasBoardStorage } from "../src/renderer/canvas-board-storage.js";
import type { CanvasDocuments } from "../src/renderer/canvas-document-node.js";
import type { ImageModel, ProjectState, ToolJob } from "../src/shared/contracts.js";
import { createAssetCanvasDocument } from "../src/shared/asset-canvas.js";
import type { ImageNodeRuntime } from "../src/renderer/asset-canvas-flow.js";

const captured = {
  props: undefined as Parameters<typeof EditorCanvas<Node>>[0] | undefined,
};
const viewport = { x: 0, y: 100, zoom: 1 };
let composerHeight = 260;
let renderForms = true;
const resizeCallbacks = new Map<Element, () => void>();
const setCenter = vi.fn();
const runMedia = vi.fn();
const upload = vi.fn(async (_projectId: string, file: File) => ({ id: "materialized", name: file.name, path: file.name, size: file.size, mediaType: "image" as const, contentType: file.type, createdAt: "2026-01-01T00:00:00.000Z" }));
const save = vi.fn(async (value) => value);
const imageModels: ImageModel[] = [];
vi.doMock(path.resolve("src/renderer/canvas-sync.ts"), () => ({ followCanvasChanges: () => () => {} }));
const backgroundRemovalModels: import("../src/shared/contracts.js").BackgroundRemovalModel[] = [];
const audioCatalog = vi.fn(async (): Promise<import("../src/shared/audio.js").AudioModelCatalog> => ({ models: [], providers: [] }));
const project = { id: "p", type: "asset-canvas" } as ProjectState;
const generate = vi.fn(async (): Promise<ToolJob> => ({ id: "generated-job", toolId: "generate-image", createdAt: new Date().toISOString(), status: "running", title: "Actions" }));
vi.doMock(path.resolve("src/renderer/editor-canvas.tsx"), async (original) => ({
  ...(await original<typeof import("../src/renderer/editor-canvas.js")>()),
  EditorCanvas: (props: Parameters<typeof EditorCanvas<Node>>[0]) => {
    captured.props = props;
    return <div>{props.nodes.map((node) => <div className="react-flow__node" data-id={node.id} key={node.id}>
      {renderForms && node.type !== "asset" && node.data.panelOpen ? <div className="canvas-node-auxiliary" /> : null}
    </div>)}{props.children}</div>;
  },
}));
vi.doMock("@xyflow/react", async (original) => ({
  ...(await original<typeof import("@xyflow/react")>()),
  useViewport: () => viewport,
  NodeToolbar: ({
    nodeId,
    offset,
    position,
    children,
  }: {
    nodeId: string;
    offset: number;
    position: string;
    children: ReactNode;
  }) => (
    <div
      data-toolbar-node={nodeId}
      data-offset={offset}
      data-position={position}
    >
      {children}
    </div>
  ),
}));
vi.doMock(path.resolve("src/renderer/canvas-api.ts"), async (original) => ({
  ...(await original<typeof import("../src/renderer/canvas-api.js")>()),
  runCanvasMedia: runMedia,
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
  listImageModelCatalog: async () => ({ models: imageModels, providers: [], backgroundRemovalModels }),
  listVideoModelCatalog: async () => ({ models: [], providers: [] }),
  listAudioModelCatalog: audioCatalog,
  getProjectCover: async () => new Blob(),
  listModel3DCatalog: async () => ({ models: [], providers: [] }),
  listModel3DOperations: async () => [],
  addCanvasMedia: upload,
  getWorkspaceAsset: async () => new Blob(),
}));
const { setTemplateExampleStore } = await import("../src/renderer/template-example-cache.js");
const { CanvasAssetProvider, canvasAssetSources } = await import("../src/renderer/use-workspace-asset-url.js");
// A video the canvas has, for the tools that preview it.
const VIDEO = { id: "video", name: "clip.mp4", path: "clip.mp4", size: 1, mediaType: "video" as const, contentType: "video/mp4", createdAt: "2026-01-01T00:00:00.000Z" };
const { CanvasBoardEditor } =
  await import("../src/renderer/asset-canvas-workspace.js");
const { CanvasTableStorage } =
  await import("../src/renderer/canvas-table-storage.js");
let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  composerHeight = 260;
  renderForms = true;
  resizeCallbacks.clear();
  vi.stubGlobal("ResizeObserver", class {
    private observed = new Set<Element>();
    constructor(private callback: () => void) {}
    observe(element: Element) { this.observed.add(element); resizeCallbacks.set(element, this.callback); }
    disconnect() { this.observed.forEach((element) => resizeCallbacks.delete(element)); }
  });
  const getRect = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("react-flow__node")) return { ...getRect.call(this), bottom: 300, height: 240 * viewport.zoom } as DOMRect;
    if (this.classList.contains("canvas-node-auxiliary")) return { ...getRect.call(this), bottom: 300 + composerHeight * viewport.zoom, height: composerHeight * viewport.zoom } as DOMRect;
    return getRect.call(this);
  });
  localStorage.clear();
  runMedia.mockReset();
  imageModels.length = 0;
  audioCatalog.mockResolvedValue({ models: [], providers: [] });
  delete project.mediaModelDefaults;
  backgroundRemovalModels.length = 0;
  imageModels.push({ provider: "google", id: "image-ref", name: "Reference image", providerName: "Google", sizes: ["1024x1024"], generationOptions: [{ resolution: "1K", aspectRatio: "1:1" }, { resolution: "1K", aspectRatio: "4:3" }], supportsReferenceImage: true, maxReferenceImages: 4, maxOutputs: 1, protocol: "gemini-generate-content" });
  Object.assign(viewport, { x: 0, y: 100, zoom: 1 });
  const canvas = createAssetCanvasDocument();
  canvas.nodes = [
    { id: "first", type: "asset" as const, position: { x: 0, y: 0 }, data: { assetId: "first", mediaType: "image" as const } },
    { id: "second", type: "image" as const, position: { x: 600, y: 300 }, data: { assetId: "second", prompt: "Snow tiles. Use no more than 16 colors across all artwork.", params: { resolution: "1K" as const, aspectRatio: "1:1" as const }, images: [] } },
  ];
  canvas.editorLayout.nodes = Object.fromEntries(
    canvas.nodes.map((node) => [node.id, node.position]),
  );
  const storage: CanvasBoardStorage = {
    key: "p:b",
    boardId: "b",
    load: async () => structuredClone(canvas),
    save,
    refresh: async () => undefined,
    reconcile: (_submitted, current) => current,
    resolveConflict: async (_version, value) => value,
    jobs: async () => [],
    generate,
    cancel: vi.fn(),
  };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      <CanvasAssetProvider assets={canvasAssetSources("p", [VIDEO])}><CanvasBoardEditor
        project={project}
        storage={storage}
        documents={{ documents: [] } as unknown as CanvasDocuments}
        tables={{
          storage: new CanvasTableStorage("p"),
          open: vi.fn(),
          add: vi.fn(),
        }}
        assets={[VIDEO]}
      /></CanvasAssetProvider>,
    ),
  );
  await act(async () =>
    captured.props!.onInit!({
      setCenter,
      getViewport: () => viewport,
    } as never),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function select(id: string) {
  await act(async () =>
    captured.props!.onNodesChange!(
      captured.props!.nodes.map((node) => ({
        type: "select",
        id: node.id,
        selected: node.id === id,
      })),
    ),
  );
}
async function chooseTool(category: string, label: string) {
  await act(async () => container.querySelector<HTMLButtonElement>(`.asset-media-toolbar > .asset-media-toolbar-group > [aria-label="${category}"]`)!.click());
  await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((button) => button.textContent === label)!.click());
}
async function submit() {
  await act(async () =>
    container
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
}
it("anchors to the selected node and leaves room for its scaled generation form", async () => {
  Object.assign(viewport, { y: 300 });
  await select("first");
  expect(
    container
      .querySelector("[data-toolbar-node]")
      ?.getAttribute("data-toolbar-node"),
  ).toBe("first");
  expect(
    container.querySelector("[data-toolbar-node]")?.getAttribute("data-offset"),
  ).toBe("10");
  expect(
    container
      .querySelector("[data-toolbar-node]")
      ?.getAttribute("data-position"),
  ).toBe("top");
  Object.assign(viewport, { zoom: 0.5, y: -200 });
  await select("second");
  expect(
    container
      .querySelector("[data-toolbar-node]")
      ?.getAttribute("data-toolbar-node"),
  ).toBe("second");
  expect(
    container.querySelector("[data-toolbar-node]")?.getAttribute("data-offset"),
  ).toBe("140");
  expect(
    container
      .querySelector("[data-toolbar-node]")
      ?.getAttribute("data-position"),
  ).toBe("bottom");
});

it("moves a bottom toolbar after the form as it grows and removes the extra offset when the form closes", async () => {
  viewport.y = -300;
  await select("second");
  const toolbar = () => container.querySelector('[data-toolbar-node="second"]')!;
  expect(toolbar().getAttribute("data-position")).toBe("bottom");
  expect(toolbar().getAttribute("data-offset")).toBe("270");
  const form = container.querySelector('.react-flow__node[data-id="second"] .canvas-node-auxiliary')!;
  composerHeight = 420;
  await act(async () => resizeCallbacks.get(form)!());
  expect(toolbar().getAttribute("data-offset")).toBe("430");
  await act(async () => captured.props!.onSelectionStart!({} as never));
  expect(container.querySelector(".canvas-node-auxiliary")).toBeNull();
  expect(toolbar().getAttribute("data-offset")).toBe("10");
  await act(async () => captured.props!.onSelectionEnd!({} as never));
});

it("keeps the form offset out of a top toolbar and recalculates it when zoom changes", async () => {
  viewport.y = 400;
  await select("second");
  const toolbar = () => container.querySelector('[data-toolbar-node="second"]')!;
  expect(toolbar().getAttribute("data-position")).toBe("top");
  expect(toolbar().getAttribute("data-offset")).toBe("10");
  Object.assign(viewport, { y: -200, zoom: 0.5 });
  await select("second");
  expect(toolbar().getAttribute("data-position")).toBe("bottom");
  expect(toolbar().getAttribute("data-offset")).toBe("140");
  Object.assign(viewport, { y: -600, zoom: 2 });
  await select("second");
  expect(toolbar().getAttribute("data-offset")).toBe("530");
});

it("reserves form space when React Flow mounts the input panel after the toolbar", async () => {
  renderForms = false;
  viewport.y = -300;
  await select("second");
  const toolbar = () => container.querySelector('[data-toolbar-node="second"]')!;
  expect(toolbar().getAttribute("data-offset")).toBe("10");
  const form = document.createElement("div");
  form.className = "canvas-node-auxiliary";
  await act(async () => container.querySelector('.react-flow__node[data-id="second"]')!.append(form));
  expect(toolbar().getAttribute("data-offset")).toBe("270");
  composerHeight = 420;
  await act(async () => resizeCallbacks.get(form)!());
  expect(toolbar().getAttribute("data-offset")).toBe("430");
});

it("uses the canvas position of a nested media node to choose the toolbar side", async () => {
  await act(async () => captured.props!.onNodesChange!([
    { type: "add", item: { id: "outer", type: "group", position: { x: 0, y: 500 }, width: 1200, height: 800, data: { name: "Outer" } } },
    { type: "add", item: { id: "inner", type: "group", parentId: "outer", position: { x: 0, y: 50 }, width: 800, height: 600, data: { name: "Inner" } } },
    { type: "replace", id: "second", item: { ...captured.props!.nodes.find((node) => node.id === "second")!, parentId: "inner", position: { x: 20, y: 5 } } },
  ]));
  await select("second");
  const toolbar = container.querySelector('[data-toolbar-node="second"]')!;
  expect(toolbar.getAttribute("data-position")).toBe("top");
  expect(toolbar.getAttribute("data-offset")).toBe("10");
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Image tools"]')!.click());
  expect(container.querySelector('[role="menu"]')?.classList.contains("is-below")).toBe(false);
});

it("shows only categories until opened, including GIF and frame actions on generated images", async () => {
  await select("second");
  expect(container.querySelectorAll(".asset-media-toolbar > .asset-media-toolbar-group")).toHaveLength(3);
  expect(container.querySelector('[aria-label="Character actions"]')).toBeNull();
  expect(container.querySelector('[role="menuitem"]')).toBeNull();
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Frame Animation"]')!.click());
  expect([...container.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent)).toEqual([
    "Extract GIF frames", "Compose GIF", "Compose video",
  ]);
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Image tools"]')!.click());
  expect([...container.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent)).toEqual(["Remove background", "Crop image", "Fix pixel art", "Check pixel art"]);
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(container.querySelector('[role="menuitem"]')).toBeNull();
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Frame Animation"]')!.click());
  await select("first");
  expect(container.querySelector('[role="menuitem"]')).toBeNull();
});

it("runs pixel-art fixing immediately and creates a derived asset", async () => {
  runMedia.mockResolvedValue({ kind: "asset", asset: {
    id: "fixed", name: "pixel-art-fixed.png", path: "pixel-art-fixed.png", size: 1,
    mediaType: "image", contentType: "image/png", createdAt: "2026-01-01T00:00:00.000Z",
  } });
  await select("first");
  await chooseTool("Image tools", "Fix pixel art");
  await vi.waitFor(() => expect(runMedia).toHaveBeenCalledWith("p", {
    boardId: "b", operation: "fix-pixel-art", assetIds: ["first"], options: {},
  }));
  // What it made shows on the board, with no notice on top of it.
  await vi.waitFor(() => expect(captured.props?.nodes.some((node) => node.data.assetId === "fixed")).toBe(true));
  expect(container.querySelector(".canvas-notice")).toBeNull();
});

it("checks pixel art without creating nodes and lists failed rules", async () => {
  runMedia.mockResolvedValue({ kind: "pixel-check", checks: {
    reports: [{ width: 64, height: 64, scale: 1, passed: false, items: [{ id: "colors", status: "fail", value: "40", expected: "≤ 16" }] }],
  } });
  await select("second");
  await chooseTool("Image tools", "Check pixel art");
  await vi.waitFor(() => expect(runMedia).toHaveBeenCalledWith("p", {
    boardId: "b", operation: "check-pixel-art", assetIds: ["second"], options: { colors: 16 },
  }));
  const dialog = await vi.waitFor(() => container.querySelector('[role="dialog"][aria-label="Pixel art check"]')!);
  expect(dialog.textContent).toContain("1 image has failed checks.");
  expect(dialog.querySelector("tr.is-fail")!.textContent).toContain("Colors");
  expect(captured.props!.nodes).toHaveLength(2);
});

it.each([
  { selected: "first", pixelStyle: undefined, options: {} },
  { selected: "second", pixelStyle: "coarse" as const, options: { colors: 8 } },
  { selected: "second", pixelStyle: "detailed" as const, options: { colors: 48 } },
])("checks $selected with the relevant saved palette $pixelStyle", async ({ selected, pixelStyle, options }) => {
  if (pixelStyle) {
    const image = captured.props!.nodes.find((node) => node.id === selected)!;
    await act(async () => captured.props!.onNodesChange!([
      { type: "replace", id: selected, item: { ...image, data: { ...image.data, pixelStyle } } },
    ]));
  }
  runMedia.mockResolvedValue({ kind: "pixel-check", checks: { reports: [] } });
  await select(selected);
  await chooseTool("Image tools", "Check pixel art");
  await vi.waitFor(() => expect(runMedia).toHaveBeenCalledWith("p", {
    boardId: "b", operation: "check-pixel-art", assetIds: [selected], options,
  }));
});

it("shows a direct pixel-art processing error", async () => {
  runMedia.mockRejectedValue(new Error("Pixel-art processing failed"));
  await select("first");
  await chooseTool("Image tools", "Fix pixel art");
  await vi.waitFor(() => expect(container.textContent).toContain("Pixel-art processing failed"));
});

it("opens categories on hover and disables every multi-image tool for one image", async () => {
  await select("first");
  const gifCategory = container.querySelector<HTMLButtonElement>('[aria-label="Frame Animation"]')!;
  await act(async () => gifCategory.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
  expect(gifCategory.getAttribute("aria-expanded")).toBe("true");
  for (const label of ["Compose GIF", "Compose video", "Extract GIF frames"]) {
    const item = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((button) => button.textContent === label)!;
    expect(item.disabled).toBe(true);
    await act(async () => item.click());
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  }
  const processingCategory = container.querySelector<HTMLButtonElement>('[aria-label="Image tools"]')!;
  await act(async () => processingCategory.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
  expect(gifCategory.getAttribute("aria-expanded")).toBe("false");
  await act(async () => captured.props!.onNodesChange!(captured.props!.nodes.map((node) => ({ type: "select", id: node.id, selected: true }))));
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Frame Animation"]')!.click());
  expect([...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((button) => button.textContent === "Compose GIF")?.disabled).toBe(false);
});

it("shows only the frame-strip button for a selected video", async () => {
  await act(async () => captured.props!.onNodesChange!([{
    type: "add",
    item: { id: "video", type: "asset", position: { x: 0, y: 600 }, data: { assetId: "video", mediaType: "video" } },
  }]));
  await select("video");
  expect(container.querySelectorAll(".asset-media-toolbar-button")).toHaveLength(1);
  const button = container.querySelector<HTMLButtonElement>(".asset-media-toolbar-button")!;
  expect(button.textContent).toBe("Pull frame strip");
  expect(container.textContent).not.toContain("Extract video frames");
  await act(async () => button.click());
  expect(container.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe("Pull frame strip");
});

it("turns a template example into the node's output before running a media tool", async () => {
  const fetchExample = vi.fn(async () => new Response(new Blob(["pixels"], { type: "image/webp" })));
  vi.stubGlobal("fetch", fetchExample);
  runMedia.mockRejectedValue(new Error("Split failed"));
  await act(async () => captured.props!.onNodesChange!([
    { type: "add", item: { id: "example", type: "image", position: { x: 0, y: 600 }, data: { prompt: "", images: [], exampleImage: "classic/monster" } } },
    { type: "add", item: { id: "reference", type: "image", position: { x: 600, y: 600 }, data: { prompt: "", images: [], sourceInput: true, exampleImage: "reference/creature" } } },
  ]));
  await select("reference");
  expect(container.querySelector(".asset-media-toolbar")).toBeNull();
  await select("example");
  await chooseTool("Grid split", "4 cells (2 × 2)");
  expect(fetchExample).toHaveBeenCalledTimes(1);
  expect(upload).toHaveBeenCalledWith("p", expect.objectContaining({ name: "monster.webp" }), "image/webp");
  expect(captured.props!.nodes.find((node) => node.id === "example")?.data.assetId).toBe("materialized");
  expect(runMedia).toHaveBeenCalledWith("p", {
    boardId: "b",
    operation: "split-image-grid", assetIds: ["materialized"],
    options: { columns: 2, rows: 2, format: "png" },
  });
});

const imageRuntime = (id: string) => captured.props!.nodes.find((node) => node.id === id)!.data.imageRuntime as ImageNodeRuntime & { error?: string };

it("generates from a template reference slot by uploading its example", async () => {
  const fetchExample = vi.fn(async () => new Response(new Blob(["pixels"], { type: "image/webp" })));
  vi.stubGlobal("fetch", fetchExample);
  await act(async () => captured.props!.onNodesChange!([
    { type: "add", item: { id: "reference", type: "image", position: { x: 0, y: 600 }, data: { prompt: "", images: [], sourceInput: true, exampleImage: "reference/creature" } } },
    { type: "add", item: { id: "generator", type: "image", position: { x: 600, y: 600 }, data: { prompt: "a slime", model: { provider: "google", id: "image-ref" }, resolution: "1K", aspectRatio: "1:1", images: [{ type: "node", nodeId: "reference" }] } } },
  ]));
  const reference = imageRuntime("generator").references[0]!;
  expect(reference.assetId).toBeUndefined();
  expect(reference.exampleUrl).toBe("https://assets.ohmygame.ai/template-examples/pixel/reference/creature.webp");

  await act(async () => imageRuntime("generator").onGenerate());

  expect(fetchExample).toHaveBeenCalledWith("https://assets.ohmygame.ai/template-examples/pixel/reference/creature.webp");
  expect(upload).toHaveBeenCalledWith("p", expect.objectContaining({ name: "creature.webp" }), "image/webp");
  expect(captured.props!.nodes.find((node) => node.id === "reference")?.data.assetId).toBe("materialized");
  const saved = save.mock.calls.at(-1)![0] as { nodes: Array<{ id: string; data: { assetId?: string } }> };
  expect(saved.nodes.find((node) => node.id === "reference")?.data.assetId).toBe("materialized");
  expect(generate).toHaveBeenCalledWith("generator");
  expect(save.mock.invocationCallOrder.at(-1)).toBeLessThan(generate.mock.invocationCallOrder.at(-1)!);
});

it("keeps each example it fetches and generates from that copy while offline", async () => {
  const saved = new Map<string, Blob>();
  setTemplateExampleStore({ get: async (url) => saved.get(url), put: async (url, image) => { saved.set(url, image); } });
  const exampleUrl = "https://assets.ohmygame.ai/template-examples/pixel/reference/creature.webp";
  const addSlot = (suffix: string) => act(async () => captured.props!.onNodesChange!([
    { type: "add", item: { id: `reference-${suffix}`, type: "image", position: { x: 0, y: 600 }, data: { prompt: "", images: [], sourceInput: true, exampleImage: "reference/creature" } } },
    { type: "add", item: { id: `generator-${suffix}`, type: "image", position: { x: 600, y: 600 }, data: { prompt: "a slime", model: { provider: "google", id: "image-ref" }, resolution: "1K", aspectRatio: "1:1", images: [{ type: "node", nodeId: `reference-${suffix}` }] } } },
  ]));
  try {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Blob(["pixels"], { type: "image/webp" }))));
    await addSlot("online");
    await act(async () => imageRuntime("generator-online").onGenerate());
    expect(saved.has(exampleUrl)).toBe(true);

    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    upload.mockClear();
    generate.mockClear();
    await addSlot("offline");
    await act(async () => imageRuntime("generator-offline").onGenerate());
    expect(upload).toHaveBeenCalledWith("p", expect.objectContaining({ name: "creature.webp" }), "image/webp");
    expect(generate).toHaveBeenCalledWith("generator-offline");
  } finally {
    setTemplateExampleStore({ get: async () => undefined, put: async () => undefined });
  }
});

it("reports an unavailable template example instead of generating", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 404 })));
  await act(async () => captured.props!.onNodesChange!([
    { type: "add", item: { id: "reference", type: "image", position: { x: 0, y: 600 }, data: { prompt: "", images: [], sourceInput: true, exampleImage: "reference/creature" } } },
    { type: "add", item: { id: "generator", type: "image", position: { x: 600, y: 600 }, data: { prompt: "a slime", model: { provider: "google", id: "image-ref" }, resolution: "1K", aspectRatio: "1:1", images: [{ type: "node", nodeId: "reference" }] } } },
  ]));

  await act(async () => imageRuntime("generator").onGenerate());

  expect(upload).not.toHaveBeenCalled();
  expect(generate).not.toHaveBeenCalled();
  expect(imageRuntime("generator").error).toBe("Could not load the example image. Check your network connection and try again.");
});

it("runs a grid preset immediately without a confirmation dialog", async () => {
  runMedia.mockRejectedValue(new Error("Split failed"));
  await select("first");
  await chooseTool("Grid split", "4 cells (2 × 2)");
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  expect(runMedia).toHaveBeenCalledWith("p", {
    boardId: "b",
    operation: "split-image-grid", assetIds: ["first"],
    options: { columns: 2, rows: 2, format: "png" },
  });
  expect(container.textContent).toContain("Split failed");
});

it("selects video frames while previewing the source video", async () => {
  await act(async () => captured.props!.onNodesChange!([{
    type: "add",
    item: { id: "video", type: "asset", position: { x: 0, y: 600 }, data: { assetId: "video", mediaType: "video" } },
  }]));
  await select("video");
  await act(async () => container.querySelector<HTMLButtonElement>(".asset-media-toolbar-button")!.click());
  expect(container.querySelector(".asset-media-tool-input-count")).toBeNull();
  await act(async () => container.querySelector<HTMLInputElement>('input[name="video-range"][value="custom"]')!.click());
  expect(container.querySelectorAll(".asset-media-tool-range-row .asset-media-tool-range-fields input")).toHaveLength(2);
  await act(async () => container.querySelector<HTMLInputElement>('input[name="video-range"][value="all"]')!.click());
  const video = container.querySelector<HTMLVideoElement>(".asset-video-frame-editor video")!;
  expect(video).not.toBeNull();
  Object.defineProperty(video, "duration", { value: 1 });
  await act(async () => video.dispatchEvent(new Event("loadedmetadata")));
  await act(async () => container.querySelector<HTMLInputElement>('input[name="frame-mode"][value="selected"]')!.click());
  expect(container.querySelectorAll(".asset-video-frame-strip button")).toHaveLength(8);
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Frame 2"]')!.click());
  expect(container.querySelector('[aria-label="Frame 2"]')?.getAttribute("aria-pressed")).toBe("false");
  runMedia.mockRejectedValue(new Error("Keep dialog open"));
  await submit();
  expect(runMedia).toHaveBeenCalledWith("p", {
    boardId: "b",
    operation: "video-frame-strip", assetIds: ["video"],
    options: { fps: 8, startTime: 0, duration: undefined, format: "png", selectedFrames: [0, 2, 3, 4, 5, 6, 7] },
  });
});

it("extracts the full range when the browser cannot preview a video", async () => {
  await act(async () => captured.props!.onNodesChange!([{
    type: "add",
    item: { id: "video", type: "asset", position: { x: 0, y: 600 }, data: { assetId: "video", mediaType: "video" } },
  }]));
  await select("video");
  await act(async () => container.querySelector<HTMLButtonElement>(".asset-media-toolbar-button")!.click());
  await act(async () => container.querySelector<HTMLVideoElement>(".asset-video-frame-editor video")!.dispatchEvent(new Event("error")));
  expect(container.querySelector('[role="dialog"]')?.textContent).toContain("cannot be previewed");
  expect(container.querySelector<HTMLButtonElement>('[type="submit"]')!.disabled).toBe(false);
  runMedia.mockRejectedValue(new Error("Keep dialog open"));
  await submit();
  expect(runMedia).toHaveBeenCalledWith("p", {
    boardId: "b",
    operation: "video-frame-strip", assetIds: ["video"],
    options: { fps: 8, startTime: 0, duration: undefined, format: "png" },
  });
});

it("omits layer composition when multiple images are selected", async () => {
  await act(async () => captured.props!.onNodesChange!(captured.props!.nodes.map((node) => ({ type: "select", id: node.id, selected: true }))));
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Frame Animation"]')!.click());
  const items = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
  expect(items.map((item) => item.textContent)).toEqual(["Extract GIF frames", "Compose GIF", "Compose video"]);
  expect(items.find((item) => item.textContent === "Compose GIF")?.disabled).toBe(false);
  expect(items.find((item) => item.textContent === "Compose video")?.disabled).toBe(false);
});

it("disables Remove background and says why when no provider removes backgrounds", async () => {
  await select("first");
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Image tools"]')!.click());
  const item = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((button) => button.textContent === "Remove background")!;
  expect(item.disabled).toBe(true);
  expect(item.title).toContain("Settings → Providers");
  backgroundRemovalModels.push({ provider: "plugin.fal", id: "birefnet", name: "BiRefNet", providerName: "fal" });
  await act(async () => window.dispatchEvent(new Event(MODELS_CHANGED_EVENT)));
  const enabled = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((button) => button.textContent === "Remove background")!;
  expect(enabled.disabled).toBe(false);
  expect(enabled.title).toBe("");
});

it.each([
  ["Compose GIF", "compose-gif", { fps: 8 }],
  ["Compose video", "compose-video", { fps: 12, format: "mp4" }],
] as const)("passes the reordered selection to %s", async (label, operation, options) => {
  await act(async () => captured.props!.onNodesChange!(captured.props!.nodes.map((node) => ({ type: "select", id: node.id, selected: true }))));
  runMedia.mockRejectedValue(new Error("Keep order for retry"));
  await chooseTool("Frame Animation", label);
  expect(container.querySelector(".asset-media-frame-heading")?.textContent).toContain("Frame order");
  expect([...container.querySelectorAll(".asset-media-frame-index")].map((item) => item.textContent)).toEqual(["01", "02"]);
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Move later"]:not(:disabled)')!.click());
  await submit();
  expect(runMedia).toHaveBeenCalledWith("p", { boardId: "b", operation, assetIds: ["second", "first"], options });
});

it("runs GIF extraction immediately for a single GIF node", async () => {
  await act(async () => captured.props!.onNodesChange!([{ type: "add", item: { id: "gif", type: "asset", position: { x: 0, y: 600 }, data: { assetId: "gif", mediaType: "image", contentType: "image/gif" } } }]));
  await select("gif");
  runMedia.mockRejectedValue(new Error("GIF extraction failed"));
  await chooseTool("Frame Animation", "Extract GIF frames");
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  expect(runMedia).toHaveBeenCalledWith("p", { boardId: "b", operation: "extract-gif-frames", assetIds: ["gif"], options: {} });
  expect(container.textContent).toContain("GIF extraction failed");
});

it.each([2, 3, 4, 5])("runs the %i by %i grid preset on selection", async (side) => {
  runMedia.mockRejectedValue(new Error("Keep selection"));
  await select("first");
  await chooseTool("Grid split", `${side * side} cells (${side} × ${side})`);
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  expect(runMedia).toHaveBeenCalledWith("p", { boardId: "b", operation: "split-image-grid", assetIds: ["first"], options: { columns: side, rows: side, format: "png" } });
});

it("opens a side picker on hover and runs a custom grid immediately", async () => {
  runMedia.mockRejectedValue(new Error("Keep selection"));
  await select("first");
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Grid split"]')!.click());
  const other = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((button) => button.textContent === "Other")!;
  other.parentElement!.getBoundingClientRect = () => ({ left: window.innerWidth - 100, right: window.innerWidth, width: 100 }) as DOMRect;
  await act(async () => other.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
  expect(container.querySelector<HTMLElement>('.asset-grid-submenu[role="menu"]')?.style.left).toBe("-190px");
  const cell = container.querySelector<HTMLButtonElement>('.asset-grid-picker [aria-label="3 × 2"]')!;
  await act(async () => cell.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
  expect(container.querySelectorAll(".asset-grid-picker .is-active")).toHaveLength(6);
  await act(async () => cell.click());
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  expect(runMedia).toHaveBeenCalledWith("p", { boardId: "b", operation: "split-image-grid", assetIds: ["first"], options: { columns: 3, rows: 2, format: "png" } });
});

async function cropEditor(width = 250, height = 500) {
  await select("first");
  const node = document.createElement("div");
  node.className = "react-flow__node";
  node.dataset.id = "first";
  node.innerHTML = '<div class="canvas-media-stage"><img alt="source" /></div>';
  container.append(node);
  const image = node.querySelector("img")!;
  Object.defineProperties(node.querySelector(".canvas-media-stage")!, { clientWidth: { value: width }, clientHeight: { value: height } });
  Object.defineProperties(image, { naturalWidth: { value: 1000 }, naturalHeight: { value: 2000 } });
  await chooseTool("Image tools", "Crop image");
  const editor = container.querySelector<SVGSVGElement>(".asset-inline-crop")!;
  expect(editor.parentElement).toBe(node.querySelector(".canvas-media-stage"));
  editor.getBoundingClientRect = () => ({ left: 10, top: 20, width: 250, height: 500 }) as DOMRect;
  editor.setPointerCapture = vi.fn();
  return editor;
}
function pointer(editor: Element, type: string, clientX: number, clientY: number) {
  editor.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX, clientY, pointerId: 1, button: 0 }));
}

it("crops the original tall image in source pixels at a scaled viewport", async () => {
  const editor = await cropEditor();
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  await act(async () => {
    pointer(editor, "pointerdown", 35, 70);
    pointer(editor, "pointermove", 235, 470);
    pointer(editor, "pointerup", 235, 470);
  });
  runMedia.mockRejectedValue(new Error("Retry crop"));
  await act(async () => container.querySelector<HTMLButtonElement>(".asset-crop-confirm")!.click());
  expect(runMedia).toHaveBeenCalledWith("p", { boardId: "b", operation: "crop-image", assetIds: ["first"], options: { left: 100, top: 200, width: 800, height: 1600, format: "png" } });
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Retry crop");
});

it("places the crop overlay over the image content inside a letterboxed stage", async () => {
  const editor = await cropEditor(400, 500);
  expect(editor.style.left).toBe("75px");
  expect(editor.style.top).toBe("0px");
  expect(editor.style.width).toBe("250px");
  expect(editor.style.height).toBe("500px");
});

it("maps a portrait crop to the image's measured content instead of the stage", async () => {
  const editor = await cropEditor(400, 500);
  const stage = editor.parentElement!;
  Object.defineProperty(stage, "offsetWidth", { value: 400 });
  stage.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 500 }) as DOMRect;
  const image = stage.querySelector("img")!;
  image.getBoundingClientRect = () => ({ left: 100, top: 50, width: 200, height: 400 }) as DOMRect;
  await act(async () => image.dispatchEvent(new Event("load")));
  expect(editor.style.left).toBe("100px");
  expect(editor.style.top).toBe("50px");
  expect(editor.style.width).toBe("200px");
  expect(editor.style.height).toBe("400px");
});

it("starts a new portrait crop anywhere inside the initial full-image selection", async () => {
  const editor = await cropEditor();
  const background = editor.querySelector('rect[fill="transparent"]')!;
  expect(editor.querySelector(".asset-inline-crop-selection")?.getAttribute("pointer-events")).toBe("visibleStroke");
  await act(async () => {
    pointer(background, "pointerdown", 35, 70);
    pointer(editor, "pointermove", 235, 470);
    pointer(editor, "pointerup", 235, 470);
  });
  runMedia.mockRejectedValue(new Error("Retry crop"));
  await act(async () => container.querySelector<HTMLButtonElement>(".asset-crop-confirm")!.click());
  expect(runMedia).toHaveBeenCalledWith("p", { boardId: "b", operation: "crop-image", assetIds: ["first"], options: { left: 100, top: 200, width: 800, height: 1600, format: "png" } });
});

it("constrains crop proportions, resizes a corner, and cancels with Escape", async () => {
  const editor = await cropEditor();
  const aspect = container.querySelector<HTMLSelectElement>('select[aria-label="Aspect ratio"]')!;
  await act(async () => { aspect.value = "1"; aspect.dispatchEvent(new Event("change", { bubbles: true })); });
  const selection = editor.querySelector(".asset-inline-crop-selection")!;
  expect(selection.getAttribute("width")).toBe("1000");
  expect(selection.getAttribute("height")).toBe("1000");
  await act(async () => {
    pointer(editor.querySelector('[data-handle="se"]')!, "pointerdown", 260, 395);
    pointer(editor, "pointermove", 210, 345);
    pointer(editor, "pointerup", 210, 345);
  });
  expect(selection.getAttribute("width")).toBe(selection.getAttribute("height"));
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(container.querySelector(".asset-inline-crop")).toBeNull();
  expect(runMedia).not.toHaveBeenCalled();
});

it("cancels the inline crop when another node is selected", async () => {
  await cropEditor();
  await select("second");
  expect(container.querySelector(".asset-inline-crop")).toBeNull();
  expect(container.querySelector('[data-toolbar-node="second"]')).not.toBeNull();
});

it("publishes each audio default to nodes, with project overrides and catalog refresh preserving selections", async () => {
  const speech = { provider: "global", id: "speech" }, effect = { provider: "global", id: "effect" }, music = { provider: "project", id: "music" };
  project.mediaModelDefaults = { music };
  audioCatalog.mockResolvedValue({ models: [], providers: [], defaultModels: { speech, "sound-effect": effect, music: { provider: "global", id: "music" } } });
  await act(async () => {
    window.dispatchEvent(new Event(MODELS_CHANGED_EVENT));
    captured.props!.onNodesChange!([{ type: "add", item: { id: "audio", type: "audio", position: { x: 0, y: 500 }, data: { audioKind: "music", audioModel: { provider: "manual", id: "chosen" }, prompt: "theme" } } }]);
  });
  await vi.waitFor(() => expect((captured.props!.nodes.find((node) => node.id === "audio")!.data.audioRuntime as import("../src/renderer/asset-canvas-flow.js").AudioNodeRuntime).defaultModels).toEqual({ speech, "sound-effect": effect, music }));
  expect(captured.props!.nodes.find((node) => node.id === "audio")!.data).toMatchObject({ audioKind: "music", audioModel: { provider: "manual", id: "chosen" } });
});


it("creates a dedicated cutout without charging, preserves selection across refresh and saves its operation", async () => {
  backgroundRemovalModels.push({ provider: "plugin.fal", id: "birefnet", name: "BiRefNet", providerName: "fal" });
  await act(async () => window.dispatchEvent(new Event(MODELS_CHANGED_EVENT)));
  await select("first");
  await chooseTool("Image tools", "Remove background");
  const node = captured.props!.nodes.find((candidate) => candidate.data.backgroundRemoval);
  expect(node).toMatchObject({ selected: true, data: { backgroundRemoval: true, prompt: "", model: { provider: "plugin.fal", id: "birefnet" }, images: [{ type: "node", nodeId: "first" }] } });
  expect(generate).not.toHaveBeenCalled();
  expect(runMedia).not.toHaveBeenCalled();
  backgroundRemovalModels.length = 0;
  await act(async () => { window.dispatchEvent(new Event(MODELS_CHANGED_EVENT)); await vi.advanceTimersByTimeAsync(350); });
  const restored = captured.props!.nodes.find((candidate) => candidate.id === node!.id)!;
  expect(restored.data.model).toEqual({ provider: "plugin.fal", id: "birefnet" });
  expect((restored.data.imageRuntime as ImageNodeRuntime).backgroundRemovalModels).toEqual([]);
  expect(save.mock.calls.at(-1)?.[0].nodes.find((candidate: Node) => candidate.id === node!.id).data).toMatchObject({ backgroundRemoval: true, model: { provider: "plugin.fal", id: "birefnet" } });
});
