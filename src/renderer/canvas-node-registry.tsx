import { createContext, memo, useContext, type ComponentType } from "react";
import type { Node, NodeProps } from "@xyflow/react";
import type { AssetCanvasNode, AssetCanvasNodeType } from "../shared/contracts.js";
import type { CanvasAssetCatalogEntry } from "../shared/canvas-assets.js";
import { AssetNode, CanvasGroupNode, mediaAspectRatio } from "./asset-canvas-nodes.js";
import { MediaBody, PluginBody, TextBody } from "./canvas-generation-nodes.js";
import { DocumentBody, FileBody, TableBody } from "./canvas-content-nodes.js";
import type { CanvasNodeDetails } from "./canvas-node-label.js";
import type { CanvasNodeResizeRuntime } from "./canvas-node-resizer.js";
import { useCanvasAssetSources } from "./use-workspace-asset-url.js";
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
  /** Says why something a body did failed. */
  report(message: string): void;
}
export const CanvasNodeActionsContext = createContext<CanvasNodeActions | undefined>(undefined);

/**
 * The flow node of the new editor: React Flow places it; `data.node` is the board's node, the same object until it changes.
 * `several` marks a node selected with others, whose form stays closed.
 */
export type CanvasEditorFlowNode = Node<{ node: AssetCanvasNode; several?: true }, AssetCanvasNodeType>;
/** What each node type's body gets: `formOpen` when it is the only node selected. */
export type BodyProps = { node: AssetCanvasNode; selected: boolean; formOpen: boolean; actions: CanvasNodeActions };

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

/** What each node type brings to the new editor. */
const BODIES: Record<AssetCanvasNodeType, ComponentType<BodyProps>> = {
  text: TextBody, group: GroupBody, asset: AssetBody, document: DocumentBody, table: TableBody, file: FileBody, plugin: PluginBody,
  image: MediaBody, video: MediaBody, audio: MediaBody, "model-3d": MediaBody, "animate-3d": MediaBody,
};

/** The node's body, drawn again only when its node, its selection or the editor's actions change. */
const CanvasEditorNode = memo(function CanvasEditorNode({ data, selected }: NodeProps<CanvasEditorFlowNode>) {
  const actions = useContext(CanvasNodeActionsContext), { node } = data;
  if (!actions) return null;
  const Body = BODIES[node.type];
  return <Body node={node} selected={selected} formOpen={selected && !data.several} actions={actions} />;
}, (before, after) => before.data === after.data && before.selected === after.selected);

/** React Flow's node types: every type draws through `CanvasEditorNode`, which picks its body. */
export const CANVAS_EDITOR_NODE_TYPES = Object.fromEntries(
  Object.keys(BODIES).map((type) => [type, CanvasEditorNode]),
);
