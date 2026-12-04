import { describe, expect, it } from "vitest";
import type { AssetCanvasNode } from "../src/shared/contracts.js";
import { createAssetCanvasDocument, isAssetCanvasDocument } from "../src/shared/asset-canvas.js";
import { MAX_TEXT_NODE_REFERENCES } from "../src/shared/asset-canvas-schema.js";
import type { ImageModel } from "../src/shared/contracts.js";
import type { ProjectCanvasNode } from "../src/shared/plugins.js";
import { canvasCanLink } from "../src/renderer/canvas-links.js";
import { toAssetCanvasNode, toFlowNode } from "../src/renderer/canvas-node-flow.js";
import { createCanvasClipboard, duplicateCanvasSelection, parseCanvasClipboard } from "../src/renderer/asset-canvas-clipboard.js";
import { canvasChainRuns } from "../src/shared/canvas-chains.js";
import { mergePatch } from "../src/shared/canvas-core/ops.js";
import { withCanvasSource, withoutCanvasSource } from "../src/shared/canvas-core/references.js";
import { imageModelsForProvider } from "../src/daemon/image-models.js";

const position = { x: 0, y: 0 };
const ref = (nodeId: string) => ({ type: "node" as const, nodeId });
const source = { id: "brief", type: "text" as const, position, data: { text: "A forest adventure", instruction: "" } } satisfies AssetCanvasNode;
const document = { id: "document", type: "document" as const, position, data: { documentId: "rules", references: [ref(source.id)] } } satisfies AssetCanvasNode;
const image = { id: "image", type: "image" as const, position, data: { prompt: "forest", params: { resolution: "1K", aspectRatio: "1:1" }, images: [] } } satisfies AssetCanvasNode;
const text = { id: "text", type: "text" as const, position, data: { text: "", instruction: "Summarize", references: [ref(source.id), ref(document.id), ref(image.id)] } } satisfies AssetCanvasNode;
/** Whether `to` can read `from`, through `input` on a plugin node. */
function canLink(from: AssetCanvasNode, to: AssetCanvasNode, { input, imageModels = [], pluginNodes = [] }: { input?: string; imageModels?: ImageModel[]; pluginNodes?: ProjectCanvasNode[] } = {}): boolean {
  return canvasCanLink(toFlowNode(from, imageModels, []), toFlowNode(to, imageModels, []), input, { nodes: [], media: [], imageModels, model3DModels: [], pluginNodes });
}
/** `node` once `patch` changes its data. */
const patched = (node: AssetCanvasNode, patch: Record<string, unknown> | undefined) => ({ ...node, data: mergePatch(node.data as Record<string, unknown>, patch!)[0] }) as AssetCanvasNode;
function canvas(nodes: AssetCanvasNode[]) {
  const canvas = createAssetCanvasDocument();
  canvas.nodes = nodes;
  canvas.editorLayout.nodes = Object.fromEntries(nodes.map((node) => [node.id, node.position]));
  return canvas;
}

describe("Text and Document node references", () => {
  it("saves multiple reference kinds and still accepts nodes without references", () => {
    expect(isAssetCanvasDocument(canvas([source, document, image, text]))).toBe(true);
    expect(isAssetCanvasDocument(canvas([source]))).toBe(true);
    for (const node of [text, document]) {
      const serialized = toAssetCanvasNode({ ...node, data: { ...node.data, textRuntime: undefined, documentRuntime: undefined } });
      expect(serialized).toEqual(node);
    }
  });

  it.each(["text", "document"] as const)("connects valid sources to %s with duplicate, self and capacity checks", (type) => {
    const target = (type === "text" ? { ...text, data: { ...text.data, references: [] } } : { ...document, data: { ...document.data, references: [] } }) as AssetCanvasNode;
    for (const candidate of [source, image, { ...document, id: "other-doc", data: { documentId: "other" } }]) {
      expect(canLink(candidate, target)).toBe(true);
    }
    expect(canLink(target, target)).toBe(false);
    const reading = (references: ReturnType<typeof ref>[]) => ({ ...target, data: { ...target.data, references } }) as AssetCanvasNode;
    expect(canLink(source, reading([ref(source.id)]))).toBe(false);
    expect(canLink(source, reading(Array.from({ length: MAX_TEXT_NODE_REFERENCES }, (_, i) => ref(`ref-${i}`))))).toBe(false);
    expect(canLink({ id: "video", type: "asset", position, data: { assetId: "movie", mediaType: "video" } }, target)).toBe(false);
    if (type === "document") expect(canLink({ ...document, id: "alias" }, target)).toBe(false);
  });

  it.each(["missing", "self", "same-document", "audio", "duplicate", "over-limit"])("rejects %s references in persisted boards", (invalid) => {
    const nodes: AssetCanvasNode[] = structuredClone([source, document, image, text]);
    const target = nodes[1]! as Extract<AssetCanvasNode, { type: "document" }>;
    if (invalid === "missing") target.data.references = [ref("missing")];
    if (invalid === "self") target.data.references = [ref(target.id)];
    if (invalid === "same-document") { nodes.push({ ...document, id: "alias" }); target.data.references = [ref("alias")]; }
    if (invalid === "audio") { nodes.push({ id: "audio", type: "asset", position, data: { assetId: "audio", mediaType: "audio" } }); target.data.references = [ref("audio")]; }
    if (invalid === "duplicate") target.data.references = [ref(source.id), ref(source.id)];
    if (invalid === "over-limit") {
      target.data.references = Array.from({ length: MAX_TEXT_NODE_REFERENCES + 1 }, (_, i) => ref(`extra-${i}`));
      nodes.push(...target.data.references.map((reference): AssetCanvasNode => ({ ...source, id: reference.nodeId })));
    }
    expect(isAssetCanvasDocument(canvas(nodes))).toBe(false);
  });

  it("drops a removed source from both text and document references", () => {
    expect(patched(document, withoutCanvasSource(document, source.id)).data).toMatchObject({ references: [] });
    expect(patched(text, withoutCanvasSource(text, source.id)).data).toMatchObject({ references: [ref(document.id), ref(image.id)] });
    expect(withoutCanvasSource(image, source.id)).toBeUndefined();
  });

  it("copies internal references and drops links outside the selection", () => {
    const copied = createCanvasClipboard("project", [source, document, text], []);
    expect(parseCanvasClipboard(JSON.stringify(copied))).toEqual(copied);
    let id = 0;
    const result = duplicateCanvasSelection(copied.nodes, copied.edges, position, () => `copy-${++id}`);
    expect(result.nodes[1]!.data).toMatchObject({ references: [ref("copy-1")] });
    expect(result.nodes[2]!.data).toMatchObject({ references: [ref("copy-1"), ref("copy-2")] });
    expect(isAssetCanvasDocument(canvas(result.nodes))).toBe(true);
  });
});

describe("Image node reference capacity", () => {
  it.each([[15, 16, true], [16, 16, false], [1, 2, true], [2, 2, false], [0, 0, false], [16, 20, false]] as const)(
    "validates %i existing references against a model limit of %i",
    (count, limit, accepted) => {
      const models = imageModelsForProvider("relay", "Relay", ["gpt-image-2"]);
      models[0] = { ...models[0]!, maxReferenceImages: limit, supportsReferenceImage: limit > 0 };
      const target = { ...image, data: { ...image.data, model: { provider: "relay", id: "gpt-image-2" },
        images: Array.from({ length: count }, (_, index) => ({ type: "library" as const, assetId: `reference-${index}` })),
      } };
      const candidate = { ...image, id: "new-reference" };
      expect(canLink(candidate, target, { imageModels: models })).toBe(accepted);
    },
  );
});

it("counts the generations a chain can run, leaving out what makes nothing", () => {
  const later: AssetCanvasNode = { ...image, id: "later", data: { ...image.data, images: [ref(image.id)] } };
  const nodes = [source, { ...image, data: { ...image.data, images: [ref(source.id)] } }, later];
  expect(canvasChainRuns(nodes, image.id)).toBe(2);
  expect(canvasChainRuns(nodes, source.id)).toBe(2);
  expect(canvasChainRuns(nodes, later.id)).toBe(1);
  expect(canvasChainRuns(nodes, "gone")).toBe(0);
});

it("disconnects only the chosen source and preserves library inputs and unrelated links", () => {
  const distinct = { ...image, id: "target", data: { ...image.data, images: [{ type: "library" as const, assetId: "kept" }], promptSource: ref(source.id) } };
  const next = patched(distinct, withCanvasSource(distinct, image));
  expect(next.data).toMatchObject({ images: [{ type: "library", assetId: "kept" }, ref(image.id)] });
  const removed = patched(next, withoutCanvasSource(next, image.id));
  expect(removed.data).toMatchObject({ images: [{ type: "library", assetId: "kept" }], promptSource: ref(source.id) });
  const promptRemoved = patched(removed, withoutCanvasSource(removed, source.id));
  expect(promptRemoved.data).toMatchObject({ images: [{ type: "library", assetId: "kept" }] });
  expect(promptRemoved.data).not.toHaveProperty("promptSource");
});

it("connects plugin node inputs by port and media, and keeps them through save, removal and disconnection", () => {
  const definition = {
    id: "acme/frames:blend", plugin: "acme/frames", pluginName: "Frames", title: "Blend", params: [], output: "image" as const,
    inputs: [{ id: "base", title: "Base", accepts: "image" as const }, { id: "layers", title: "Layers", accepts: "image" as const, multiple: true }, { id: "note", title: "Note", accepts: "text" as const, optional: true }],
  };
  const plugin = { id: "blend", type: "plugin" as const, position, data: { node: definition.id, params: { strength: 2 }, inputs: {} as Record<string, Array<ReturnType<typeof ref>>> } };
  const pluginNodes = [definition];
  // Without its plugin a node takes nothing; with it, each input takes only its own kind of file.
  expect(canLink(image, plugin, { input: "base" })).toBe(false);
  expect(canLink(image, plugin, { input: "base", pluginNodes })).toBe(true);
  expect(canLink(image, plugin, { input: "layers", pluginNodes })).toBe(true);
  expect(canLink(image, plugin, { input: "note", pluginNodes })).toBe(false);
  expect(canLink(source, plugin, { input: "note", pluginNodes })).toBe(true);
  const connected = patched(plugin, withCanvasSource(plugin, image, "base"));
  expect(connected.data).toEqual({ ...plugin.data, inputs: { base: [ref(image.id)] } });
  // A single input takes one source, a multiple one more; the same source isn't added twice.
  expect(canLink({ ...image, id: "other" }, connected, { input: "base", pluginNodes })).toBe(false);
  expect(canLink({ ...image, id: "other" }, connected, { input: "layers", pluginNodes })).toBe(true);
  expect(withCanvasSource(connected, image, "base")).toBeUndefined();
  expect(isAssetCanvasDocument(canvas([source, image, connected]))).toBe(true);
  const noted = patched(connected, withCanvasSource(connected, source, "note"));
  expect(patched(noted, withoutCanvasSource(noted, image.id)).data).toMatchObject({ inputs: { base: [], note: [ref(source.id)] } });
  expect(patched(noted, withoutCanvasSource(noted, source.id, "note")).data).toMatchObject({ inputs: { base: [ref(image.id)], note: [] } });
});
