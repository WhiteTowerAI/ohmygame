import type { ImageModel, Model3DModel } from "../shared/contracts.js";
import type { ProjectCanvasNode } from "../shared/plugins.js";
import { MAX_TEXT_NODE_REFERENCES } from "../shared/asset-canvas-schema.js";
import { isTextGenerationReferenceNode } from "../shared/asset-canvas.js";
import { MODEL_3D_MAX_REFERENCE_IMAGES } from "../shared/generation-config.js";
import { nodeModel3D, type AssetCanvasFlowNode } from "./asset-canvas-flow.js";
import { imageReferenceLimit, videoReferenceType, videoReferenceViews } from "./canvas-node-flow.js";
import type { CanvasMedia } from "./media-assets.js";

/** What deciding a link needs beyond its two nodes: the board, its files, and the models and plugin nodes it can use. */
export interface CanvasLinkContext {
  nodes: AssetCanvasFlowNode[];
  media: CanvasMedia[];
  imageModels: ImageModel[];
  model3DModels: readonly Model3DModel[];
  pluginNodes: readonly ProjectCanvasNode[];
}

/**
 * Whether `target` can read `source` now, through `input` for a plugin node: its kind of file, its model's
 * limits and what it already reads, not only the two node types.
 */
export function canvasCanLink(source: AssetCanvasFlowNode, target: AssetCanvasFlowNode, input: string | undefined, { nodes, media, imageModels, model3DModels, pluginNodes }: CanvasLinkContext): boolean {
  if (source.id === target.id) return false;
  if (target.type === "plugin") {
    const definition = pluginNodes.find((node) => node.id === target.data.node);
    const given = pluginSourceMedia(source, media, pluginNodes);
    return Boolean(definition?.inputs.some((candidate) => (!input || input === candidate.id) && candidate.accepts === given &&
      (target.data.inputs?.[candidate.id]?.length ?? 0) < (candidate.multiple ? MAX_TEXT_NODE_REFERENCES : 1) &&
      !(target.data.inputs?.[candidate.id] ?? []).some((reference) => reference.type === "node" && reference.nodeId === source.id)));
  }
  if (target.type === "text" || target.type === "document") {
    if (source.type === "asset" && !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(media.find((asset) => asset.id === source.data.assetId)?.contentType ?? "")) return false;
    return isTextGenerationReferenceNode(source) && (target.data.references?.length ?? 0) < MAX_TEXT_NODE_REFERENCES &&
      !target.data.references?.some((reference) => reference.type === "node" && reference.nodeId === source.id) &&
      !(source.type === "document" && target.type === "document" && source.data.documentId === target.data.documentId);
  }
  if (isSupportedImageReferenceSource(source, media) && target.type === "image") {
    return (target.data.images?.length ?? 0) < imageReferenceLimit(target, imageModels) &&
      !(target.data.images ?? []).some((image) => image.type === "node" && image.nodeId === source.id);
  }
  if (isSupportedImageReferenceSource(source, media) && target.type === "model-3d") {
    if (target.data.model3DOperation === "text" || target.data.model3DOperation === "remesh") return false;
    if (target.data.model3DOperation === "retexture" && (target.data.images?.length ?? 0) >= 1) return false;
    return (target.data.images?.length ?? 0) < (nodeModel3D(target, model3DModels)?.maxReferenceImages ?? MODEL_3D_MAX_REFERENCE_IMAGES) &&
      !(target.data.images ?? []).some((image) => image.type === "node" && image.nodeId === source.id);
  }
  if (target.type === "model-3d" && (target.data.model3DOperation === "retexture" || target.data.model3DOperation === "remesh") && isModelSource(source, media)) {
    const current = target.data.model3DSource;
    return !(current?.type === "node" && current.nodeId === source.id);
  }
  if (target.type === "animate-3d") {
    const current = target.data.images?.[0];
    return isModelSource(source, media) && !(current?.type === "node" && current.nodeId === source.id);
  }
  if ((source.type === "text" || source.type === "document") && (target.type === "image" || target.type === "video" || target.type === "audio" || target.type === "model-3d" && (target.data.model3DOperation === "text" || target.data.model3DOperation === "retexture"))) {
    return !target.data.backgroundRemoval && target.data.promptSource?.nodeId !== source.id;
  }
  if (target.type === "video") return canAddVideoReference(target, source, nodes, media);
  return false;
}

/** What a node gives a plugin node's input, as the daemon reads it. */
function pluginSourceMedia(node: AssetCanvasFlowNode, media: CanvasMedia[], pluginNodes: readonly ProjectCanvasNode[]): ProjectCanvasNode["output"] | undefined {
  if (node.type === "text" || node.type === "document") return "text";
  if (node.type === "image" || node.type === "video") return node.type;
  if (node.type === "audio") return "audio";
  if (node.type === "model-3d" || node.type === "animate-3d") return "model";
  if (node.type === "asset") return node.data.mediaType ?? (media.find((asset) => asset.id === node.data.assetId)?.contentType?.startsWith("image/") ? "image" : undefined);
  if (node.type === "plugin") return pluginNodes.find((candidate) => candidate.id === node.data.node)?.output;
  return undefined;
}

/** GLB output of a Model 3D node or a model file; only GLB can be rigged. */
function isModelSource(node: AssetCanvasFlowNode, media: CanvasMedia[]): boolean {
  if (node.type === "model-3d" || node.type === "animate-3d") return true;
  if (node.type !== "asset" || node.data.mediaType !== "model") return false;
  return media.find((asset) => asset.id === node.data.assetId)?.contentType === "model/gltf-binary";
}

function isSupportedImageReferenceSource(node: AssetCanvasFlowNode, media: CanvasMedia[]): boolean {
  if (node.type === "image") return true;
  if (node.type !== "asset" || node.data.mediaType !== "image") return false;
  const contentType = media.find((asset) => asset.id === node.data.assetId)?.contentType;
  return contentType === "image/png" || contentType === "image/jpeg" || contentType === "image/webp";
}

function canAddVideoReference(target: AssetCanvasFlowNode, source: AssetCanvasFlowNode, nodes: AssetCanvasFlowNode[], media: CanvasMedia[]): boolean {
  if (target.type !== "video" || target.id === source.id || (target.data.references ?? []).some((reference) => reference.type === "node" && reference.nodeId === source.id)) return false;
  const type = videoReferenceType(source, media);
  if (!type) return false;
  return videoReferenceViews(target, nodes, media).filter((reference) => reference.type === type).length < 9;
}
