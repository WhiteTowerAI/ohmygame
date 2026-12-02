import type { AssetCanvasNode, MediaAsset } from "./contracts.js";
import type { ProjectAsset } from "./project-assets.js";

/** A recorded asset as the canvas shows it, with what its file says. */
export interface CanvasAssetCatalogEntry extends ProjectAsset, Omit<MediaAsset, "name" | "prompt" | "model3d" | "origin" | "purpose" | "audio"> {}
export interface UnavailableCanvasAsset extends ProjectAsset {
  id: string;
  status: "missing" | "unavailable";
  message: string;
}

export function canvasNodeAssetIds(nodes: readonly AssetCanvasNode[]): string[] {
  const ids = new Set<string>();
  for (const node of nodes) {
    if ("assetId" in node.data && node.data.assetId) ids.add(node.data.assetId);
    const references = node.type === "image" || node.type === "model-3d" ? node.data.images
      : node.type === "video" ? node.data.references : node.type === "animate-3d" && node.data.source ? [node.data.source]
        : node.type === "plugin" ? Object.values(node.data.inputs).flat() : [];
    if (node.type === "model-3d" && node.data.source?.type === "library") ids.add(node.data.source.assetId);
    for (const reference of references) if (reference.type === "library") ids.add(reference.assetId);
  }
  return [...ids];
}

export function canvasNodeTitle(node: AssetCanvasNode, documents: readonly { id: string; title: string }[] = [], assets: readonly { id: string; name: string }[] | ReadonlyMap<string, { name: string }> = [], tables: readonly { id: string; title: string }[] = []): string {
  if (node.title?.trim()) return node.title.trim();
  if (node.type === "group") return node.data.name;
  if (node.type === "document") return documents.find((doc) => doc.id === node.data.documentId)?.title || "Untitled document";
  if (node.type === "table") return tables.find((table) => table.id === node.data.tableId)?.title || "Table";
  if (node.type === "asset") {
    const asset = "get" in assets ? assets.get(node.data.assetId) : assets.find((entry) => entry.id === node.data.assetId);
    return asset?.name || "Asset";
  }
  if (node.type === "file") return node.data.path.split("/").at(-1) || "File";
  if (node.type === "text") return node.data.text.trim().split("\n")[0]?.slice(0, 80) || "Text";
  if (node.type === "audio") return node.data.prompt.trim().split("\n")[0]?.slice(0, 80) || "Audio";
  if (node.type === "plugin") return node.data.node.slice(node.data.node.lastIndexOf(":") + 1);
  return { image: "Image", video: "Video", "model-3d": "3D model", "animate-3d": "Animation" }[node.type];
}
