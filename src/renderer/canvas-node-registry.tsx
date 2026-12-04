import { createContext, memo, useContext, type ComponentType } from "react";
import type { Node, NodeProps } from "@xyflow/react";
import type { AssetCanvasNode, AssetCanvasNodeType } from "../shared/contracts.js";
import type { CanvasAssetCatalogEntry } from "../shared/canvas-assets.js";
import { OUTPUT_HANDLE, type TextNodeRuntime } from "./asset-canvas-flow.js";
import { CanvasPort } from "./canvas-node-interactions.js";
import { AssetNode, CanvasGroupNode, TextNode, mediaAspectRatio } from "./asset-canvas-nodes.js";
import { CanvasNodeLabel, type CanvasNodeDetails } from "./canvas-node-label.js";
import type { CanvasNodeResizeRuntime } from "./canvas-node-resizer.js";
import { useCanvasAssetSources } from "./use-workspace-asset-url.js";
import { Layers3 } from "./icons.js";
import { t } from "./i18n.js";

/** What a node's body may do to the board, given by the editor. */
export interface CanvasNodeActions {
  /** Changes a node's fields as a JSON Merge Patch; a run with one `coalesce` key, such as typing, undoes as one. */
  change(id: string, patch: Record<string, unknown>, coalesce?: string): void;
  /** Ends a run of changes, as when a text field loses focus. */
  settle(): void;
  details(node: AssetCanvasNode): CanvasNodeDetails;
  resize(node: AssetCanvasNode): CanvasNodeResizeRuntime | undefined;
  assets: ReadonlyMap<string, CanvasAssetCatalogEntry>;
}
export const CanvasNodeActionsContext = createContext<CanvasNodeActions | undefined>(undefined);

/** The flow node of the new editor: React Flow places it; `data.node` is the board's node, the same object until it changes. */
export type CanvasEditorFlowNode = Node<{ node: AssetCanvasNode }, AssetCanvasNodeType>;
type BodyProps = { node: AssetCanvasNode; selected: boolean; actions: CanvasNodeActions };

function TextBody({ node, selected, actions }: BodyProps) {
  if (node.type !== "text") return null;
  // Writing with a model comes with the generation form in step 8b.
  const runtime = { busy: false, onChange: ({ text }: { text?: string }) => actions.change(node.id, { data: { text: text ?? "" } }, `text:${node.id}`) } as unknown as TextNodeRuntime;
  return <div onBlur={actions.settle}>
    <TextNode selected={selected} data={{ text: node.data.text, instruction: node.data.instruction, textRuntime: runtime, resizeRuntime: actions.resize(node), nodeDetails: actions.details(node) }} />
  </div>;
}

function GroupBody({ node, selected, actions }: BodyProps) {
  if (node.type !== "group") return null;
  return <CanvasGroupNode selected={selected} data={{ name: node.data.name, resizeRuntime: actions.resize(node), nodeDetails: actions.details(node) }} />;
}

function AssetBody({ node, selected, actions }: BodyProps) {
  const local = useCanvasAssetSources();
  if (node.type !== "asset") return null;
  const asset = actions.assets.get(node.data.assetId), source = local.get(node.data.assetId);
  return <AssetNode selected={selected} data={{
    ...node.data, nodeDetails: actions.details(node),
    name: asset?.name ?? source?.name ?? t("assetCanvas.missingAsset"), assetError: source?.error,
    contentType: asset?.contentType, assetDuration: asset?.duration, assetWidth: asset?.width, assetHeight: asset?.height,
    assetSize: asset?.size ?? source?.size, assetAspectRatio: mediaAspectRatio(asset),
  }} />;
}

function pendingLabel(node: AssetCanvasNode): string {
  if (node.type === "file") return t("assetCanvas.file");
  if (node.type === "plugin") return node.data.node;
  if (node.type === "model-3d") return t("assetCanvas.node.model3d");
  if (node.type === "animate-3d") return t("assetCanvas.node.animate3d");
  if (node.type === "image" || node.type === "video" || node.type === "audio" || node.type === "document" || node.type === "table") return t(`assetCanvas.node.${node.type}`);
  return node.type;
}

/** A node the new editor doesn't edit yet: its name and type, so the board stays whole. */
function PendingBody({ node, actions }: BodyProps) {
  return <div className="canvas-node canvas-media-node canvas-pending-node">
    <CanvasNodeLabel icon={Layers3} label={node.title || pendingLabel(node)} details={actions.details(node)} />
    <div data-alignment-frame className="canvas-media-stage"><div className="canvas-media-empty"><span>{t("canvas.notInNewEditor")}</span></div></div>
    {/* Its lines still show, to and from what it reads and what reads it. */}
    <CanvasPort className="canvas-media-input-handle" type="target" />
    <CanvasPort className="canvas-media-output-handle" id={OUTPUT_HANDLE} type="source" />
  </div>;
}

/**
 * What each node type brings to the new editor. Generation nodes and their form below the node come in 8b;
 * documents, tables, files and plugin nodes in 8c. Until then they show as `PendingBody`.
 */
const BODIES: Partial<Record<AssetCanvasNodeType, ComponentType<BodyProps>>> = { text: TextBody, group: GroupBody, asset: AssetBody };

/** The node's body, drawn again only when its node, its selection or the editor's actions change. */
const CanvasEditorNode = memo(function CanvasEditorNode({ data, selected }: NodeProps<CanvasEditorFlowNode>) {
  const actions = useContext(CanvasNodeActionsContext), { node } = data;
  if (!actions) return null;
  const Body = BODIES[node.type] ?? PendingBody;
  return <Body node={node} selected={selected} actions={actions} />;
}, (before, after) => before.data === after.data && before.selected === after.selected);

/** React Flow's node types: every type draws through `CanvasEditorNode`, which picks its body. */
export const CANVAS_EDITOR_NODE_TYPES = Object.fromEntries(
  (["text", "image", "video", "audio", "model-3d", "animate-3d", "asset", "file", "document", "table", "group", "plugin"] as const).map((type) => [type, CanvasEditorNode]),
);
