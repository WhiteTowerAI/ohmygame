import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssetCanvasNode } from "../src/shared/contracts.js";
import { CANVAS_CLIPBOARD_TYPE, canvasClipboardOutside, createCanvasClipboard, duplicateCanvasSelection, parseCanvasClipboard, readCanvasClipboard, writeCanvasClipboard, writeImageClipboard } from "../src/renderer/asset-canvas-clipboard.js";

/** One node copied on its own. */
const duplicateNode = (node: AssetCanvasNode, position: { x: number; y: number }, id = "copy") => duplicateCanvasSelection([node], [], position, () => id).nodes[0]!;

describe("Asset Canvas clipboard", () => {
  it("preserves readable node sizes and shared table references through copy/paste", () => {
    const node: AssetCanvasNode = { id: "table", type: "table", position: { x: 10, y: 20 }, width: 900, height: 500, data: { tableId: "balance" } };
    const copied = parseCanvasClipboard(JSON.stringify(createCanvasClipboard("project", [node], [])))!;
    expect(duplicateNode(copied.nodes[0]!, { x: 200, y: 100 }, "copy")).toMatchObject({ id: "copy", width: 900, height: 500, data: { tableId: "balance" } });
    copied.nodes[0]!.width = -1;
    expect(parseCanvasClipboard(JSON.stringify(copied))).toBeUndefined();
  });
  it("drops sizes copied from content-sized nodes on older boards", () => {
    const node = { id: "boat", type: "asset", position: { x: 0, y: 0 }, width: 330, height: 320, data: { assetId: "boat", mediaType: "image" } } as AssetCanvasNode;
    expect(parseCanvasClipboard(JSON.stringify(createCanvasClipboard("project", [node], [])))?.nodes[0]).toEqual({ id: "boat", type: "asset", position: { x: 0, y: 0 }, data: { assetId: "boat", mediaType: "image" } });
  });
  it("duplicates canonical node data with a new identity and position", () => {
    const source: AssetCanvasNode = {
      id: "text",
      type: "text",
      position: { x: 100, y: 200 },
      data: { text: "Opening", instruction: "Write a title" },
    };
    const duplicate = duplicateNode(source, { x: 123, y: 238 }, "copy");

    expect(duplicate).toEqual({ ...source, id: "copy", position: { x: 120, y: 240 } });
    expect(duplicate.data).not.toBe(source.data);
  });

  it("does not reproduce graph connections", () => {
    const source: AssetCanvasNode = {
      id: "image",
      type: "image",
      position: { x: 0, y: 0 },
      data: {
        prompt: "",
        promptSource: { type: "node", nodeId: "prompt" },
        params: { resolution: "1K", aspectRatio: "1:1" },
        images: [{ type: "node", nodeId: "reference" }, { type: "library", assetId: "library" }],
      },
    };

    const duplicate = duplicateNode(source, { x: 20, y: 20 }, "copy");

    expect(duplicate.type === "image" && duplicate.data.promptSource).toBeUndefined();
    expect(duplicate.type === "image" && duplicate.data.images).toEqual([{ type: "library", assetId: "library" }]);
  });

  it("keeps an Animate node's Library model but not its connected node", () => {
    const connected: AssetCanvasNode = { id: "animate", type: "animate-3d", position: { x: 0, y: 0 }, data: { source: { type: "node", nodeId: "model" }, params: { heightMeters: 1.7 }, actionIds: [0] } };
    const library: AssetCanvasNode = { ...connected, data: { ...connected.data, source: { type: "library", assetId: "hero" } } };

    expect(duplicateNode(connected, { x: 0, y: 0 }, "copy").data).toEqual({ params: { heightMeters: 1.7 }, actionIds: [0] });
    expect(duplicateNode(library, { x: 0, y: 0 }, "copy").data).toEqual(library.data);
  });

  it("keeps a 3D model's settings and Library inputs but none of its node inputs", () => {
    const model: AssetCanvasNode = {
      id: "model", type: "model-3d", position: { x: 0, y: 0 }, title: "Hero", width: 400, height: 300,
      data: {
        operation: "retexture", prompt: "bronze", promptSource: { type: "node", nodeId: "brief" }, source: { type: "node", nodeId: "mesh" },
        params: { targetPolycount: 3000, texture: true, pbr: false }, assetId: "result",
        images: [{ type: "node", nodeId: "art" }, { type: "library", assetId: "style" }],
      },
    };
    const library: AssetCanvasNode = { ...model, data: { ...model.data, source: { type: "library", assetId: "mesh-asset" } } };
    const { promptSource: _promptSource, source: _source, ...settings } = model.data;

    expect(duplicateNode(model, { x: 0, y: 0 }, "copy")).toEqual({ ...model, id: "copy", data: { ...settings, images: [{ type: "library", assetId: "style" }] } });
    expect(duplicateNode(library, { x: 0, y: 0 }, "copy").data).toMatchObject({ source: { type: "library", assetId: "mesh-asset" } });
  });

  it("keeps shared documents and tables but drops a document's references", () => {
    const document: AssetCanvasNode = { id: "doc", type: "document", position: { x: 0, y: 0 }, data: { documentId: "design", references: [{ type: "node", nodeId: "art" }] } };
    const table: AssetCanvasNode = { id: "table", type: "table", position: { x: 0, y: 0 }, data: { tableId: "balance" } };

    expect(duplicateNode(document, { x: 0, y: 0 }, "copy").data).toEqual({ documentId: "design", references: [] });
    expect(duplicateNode(table, { x: 0, y: 0 }, "copy").data).toEqual({ tableId: "balance" });
  });

  it("round-trips a selection and remaps its internal links and edges", () => {
    const text: AssetCanvasNode = { id: "prompt", type: "text", position: { x: 0, y: 0 }, data: { text: "A hero", instruction: "" } };
    const image: AssetCanvasNode = { id: "image", type: "image", position: { x: 400, y: 20 }, data: { prompt: "", params: { resolution: "1K", aspectRatio: "1:1" }, images: [{ type: "library", assetId: "reference" }, { type: "node", nodeId: "outside" }], promptSource: { type: "node", nodeId: text.id } } };
    const edge = { id: "link", source: text.id, target: image.id };
    const clipboard = createCanvasClipboard("project", [text, image], [edge, { id: "outside-edge", source: "outside", target: image.id }]);
    expect(parseCanvasClipboard(JSON.stringify(clipboard))).toEqual(clipboard);
    let sequence = 0;
    const copy = duplicateCanvasSelection(clipboard.nodes, clipboard.edges, { x: 100, y: 100 }, () => `new-${++sequence}`);
    expect(copy.nodes.map((node) => node.position)).toEqual([{ x: 100, y: 100 }, { x: 500, y: 120 }]);
    expect(copy.nodes[1]!.data).toMatchObject({ promptSource: { type: "node", nodeId: "new-1" }, images: [{ type: "library", assetId: "reference" }] });
    expect(copy.edges).toEqual([{ id: "new-3", source: "new-1", target: "new-2" }]);
    expect(image.data).toMatchObject({ promptSource: { type: "node", nodeId: "prompt" } });
  });

  it("remaps a 3D model's image and animation source within the copied group", () => {
    const image: AssetCanvasNode = { id: "art", type: "asset", position: { x: 0, y: 0 }, data: { assetId: "hero", mediaType: "image" } };
    const model: AssetCanvasNode = { id: "model", type: "model-3d", position: { x: 400, y: 0 }, data: { params: { targetPolycount: 1000, texture: true, pbr: true }, images: [{ type: "node", nodeId: image.id }, { type: "node", nodeId: "external" }] } };
    const animation: AssetCanvasNode = { id: "animation", type: "animate-3d", position: { x: 800, y: 0 }, data: { params: { heightMeters: 1.7 }, actionIds: [0], source: { type: "node", nodeId: model.id } } };
    const copy = duplicateCanvasSelection([image, model, animation], [], { x: 20, y: 20 }, (() => { let i = 0; return () => `copy-${++i}`; })());
    expect(copy.nodes[1]!.data).toMatchObject({ images: [{ type: "node", nodeId: "copy-1" }] });
    expect(copy.nodes[2]!.data).toMatchObject({ source: { type: "node", nodeId: "copy-2" } });
    expect(duplicateNode(model, { x: 0, y: 0 }).data).toMatchObject({ images: [] });
  });

  it("rejects corrupt clipboard graphs and non-canvas text", () => {
    const node: AssetCanvasNode = { id: "a", type: "text", position: { x: 0, y: 0 }, data: { text: "hello", instruction: "" } };
    const value = createCanvasClipboard("p", [node], []);
    expect(parseCanvasClipboard("ordinary pasted text")).toBeUndefined();
    expect(parseCanvasClipboard(JSON.stringify({ ...value, nodes: [node, node] }))).toBeUndefined();
    expect(parseCanvasClipboard(JSON.stringify({ ...value, edges: [{ id: "e", source: "a", target: "missing" }] }))).toBeUndefined();
    expect(parseCanvasClipboard(JSON.stringify({ ...value, nodes: [{ ...node, position: { x: null, y: 0 } }] }))).toBeUndefined();
  });

  it("gives other apps one image node's picture or the words of text nodes", () => {
    const at = { x: 0, y: 0 };
    const picture: AssetCanvasNode = { id: "p", type: "image", position: at, data: { prompt: "A boat", params: { resolution: "1K", aspectRatio: "1:1" }, images: [], assetId: "boat" } };
    const upload = { id: "u", type: "asset", position: at, data: { assetId: "sea", mediaType: "image" } } as AssetCanvasNode;
    const title: AssetCanvasNode = { id: "t", type: "text", position: at, data: { text: "Opening", instruction: "" } };
    const ending: AssetCanvasNode = { id: "e", type: "text", position: at, data: { text: "Ending", instruction: "" } };
    expect(canvasClipboardOutside([picture])).toEqual({ imageAssetId: "boat" });
    expect(canvasClipboardOutside([upload])).toEqual({ imageAssetId: "sea" });
    expect(canvasClipboardOutside([{ ...picture, data: { ...picture.data, assetId: undefined } }])).toEqual({});
    expect(canvasClipboardOutside([picture, upload])).toEqual({});
    expect(canvasClipboardOutside([title, ending])).toEqual({ text: "Opening\n\nEnding" });
    expect(canvasClipboardOutside([title, picture])).toEqual({});
  });

  describe("system clipboard", () => {
    let written: Record<string, Blob | Promise<Blob>>[] = [];
    function stubClipboard(write: (items: { entries: Record<string, Blob | Promise<Blob>> }[]) => Promise<void>) {
      written = [];
      vi.stubGlobal("ClipboardItem", class { constructor(public entries: Record<string, Blob | Promise<Blob>>) {} });
      vi.stubGlobal("navigator", { clipboard: {
        write: async (items: { entries: Record<string, Blob | Promise<Blob>> }[]) => { await write(items); written.push(items[0]!.entries); },
        read: async () => written.map((entries) => ({ types: Object.keys(entries), getType: async (type: string) => entries[type]! })),
      } });
    }
    afterEach(() => { vi.unstubAllGlobals(); });
    const node: AssetCanvasNode = { id: "p", type: "image", position: { x: 0, y: 0 }, data: { prompt: "A boat", params: { resolution: "1K", aspectRatio: "1:1" }, images: [], assetId: "boat" } };

    it("writes nodes beside their image and reads them back", async () => {
      stubClipboard(async () => {});
      const value = createCanvasClipboard("project", [node], []);
      await expect(writeCanvasClipboard(value, { png: Promise.resolve(new Blob(["png"], { type: "image/png" })) })).resolves.toBe(true);
      expect(Object.keys(written[0]!)).toEqual([CANVAS_CLIPBOARD_TYPE, "image/png"]);
      expect(await readCanvasClipboard()).toEqual(value);
    });

    it("still copies the nodes when their image can't be read", async () => {
      stubClipboard(async ([item]) => { await Promise.all(Object.values(item!.entries)); });
      const value = createCanvasClipboard("project", [node], []);
      await expect(writeCanvasClipboard(value, { png: Promise.reject(new Error("gone")) })).resolves.toBe(false);
      expect(Object.keys(written[0]!)).toEqual([CANVAS_CLIPBOARD_TYPE]);
      expect(await readCanvasClipboard()).toEqual(value);
    });

    it("never lets an image still loading replace a later copy", async () => {
      // Like Chromium, the clipboard writes nothing until every entry has loaded.
      stubClipboard(async ([item]) => { await Promise.all(Object.values(item!.entries)); });
      let loaded!: (blob: Blob) => void;
      const first = writeCanvasClipboard(createCanvasClipboard("project", [node], []), { png: new Promise((resolve) => { loaded = resolve; }) });
      const text: AssetCanvasNode = { id: "t", type: "text", position: { x: 0, y: 0 }, data: { text: "Opening", instruction: "" } };
      const later = createCanvasClipboard("project", [text], []);
      await writeCanvasClipboard(later, { text: "Opening" });
      loaded(new Blob(["png"], { type: "image/png" }));
      await expect(first).resolves.toBe(true);
      expect(written).toHaveLength(1);
      expect(await readCanvasClipboard()).toEqual(later);
      // A picture copied from the viewer counts as a later copy too.
      let pending!: (blob: Blob) => void;
      const loading = writeCanvasClipboard(later, { png: new Promise((resolve) => { pending = resolve; }) });
      await writeImageClipboard(Promise.resolve(new Blob(["viewer"], { type: "image/png" })));
      pending(new Blob(["png"], { type: "image/png" }));
      await expect(loading).resolves.toBe(true);
      expect(Object.keys(written.at(-1)!)).toEqual(["image/png"]);
    });

    it("finds no nodes in what other apps copied", async () => {
      stubClipboard(async () => {});
      written.push({ "text/plain": new Blob(["hello"], { type: "text/plain" }) });
      expect(await readCanvasClipboard()).toBeUndefined();
    });
  });
});

it("drops audio references and subtitles from audio nodes copied before they were removed", () => {
  const value = { format: "ohmygame/canvas-nodes", version: 1, projectId: "p", edges: [], nodes: [
    { id: "scene", type: "audio", position: { x: 0, y: 0 }, data: { prompt: "Use @Audio7", subtitles: true, audioReferenceSerial: 9, audioReferences: [{ id: "Audio7", type: "audio", source: { type: "library", assetId: "rain" } }] } },
  ] };
  expect(parseCanvasClipboard(JSON.stringify(value))?.nodes).toEqual([{ id: "scene", type: "audio", position: { x: 0, y: 0 }, data: { prompt: "Use @Audio7" } }]);
});

it("reads audio nodes copied before they were merged", () => {
  const value = { format: "ohmygame/canvas-nodes", version: 1, projectId: "p", edges: [], nodes: [
    { id: "line", type: "speech", position: { x: 0, y: 0 }, data: { text: "Hello", voiceId: "v" } },
    { id: "rain", type: "sound-effect", position: { x: 300, y: 0 }, data: { prompt: "Rain", negativePrompt: "thunder", loop: true } },
  ] };
  expect(parseCanvasClipboard(JSON.stringify(value))?.nodes).toEqual([
    { id: "line", type: "audio", position: { x: 0, y: 0 }, data: { prompt: "Hello", params: { voiceId: "v" } } },
    { id: "rain", type: "audio", position: { x: 300, y: 0 }, data: { prompt: "Rain", params: { loop: true } } },
  ]);
});
