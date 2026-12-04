import { NodeToolbar, Position, useViewport } from "@xyflow/react";
import type { AssetCanvasNode } from "../shared/contracts.js";
import { canvasNodeTitle } from "../shared/canvas-assets.js";
import { canvasChainRuns, canvasDownstream, canvasNodeRuns } from "../shared/canvas-chains.js";
import { canvasAbsolutePosition, type Groupable } from "./canvas-groups.js";
import { errorMessage } from "./asset-canvas-flow.js";
import { MediaPicker, type ProjectMedia } from "./media-picker.js";
import { Button, Dialog } from "./ui/index.js";
import { Layers3, Play } from "./icons.js";
import { t } from "./i18n.js";

/** Running a group, a chain again from a node, or a chain once per picked image: what both editors share. */

/** At most this many of a group's nodes run at once. */
const GROUP_GENERATION_CONCURRENCY = 3;

/**
 * Runs a group's plan: each node once the nodes it depends on have finished, a few at a time. A node whose
 * dependency failed fails too. Returns what failed, one "title: reason" line each, and nothing once `signal` aborts.
 */
export async function runCanvasGroup(plan: readonly { node: AssetCanvasNode; dependencies: string[] }[], run: (node: AssetCanvasNode) => Promise<void>, signal: AbortSignal): Promise<string[]> {
  const failed = new Set<string>(), completed = new Set<string>(), failures: string[] = [];
  const pending = new Map(plan.map((item) => [item.node.id, item]));
  const running = new Map<string, Promise<void>>();
  const execute = async (item: (typeof plan)[number]) => {
    try {
      if (signal.aborted) return;
      if (item.dependencies.some((id) => failed.has(id))) throw new Error(t("assetCanvas.groupDependencyFailed"));
      await run(item.node);
    } catch (cause) {
      if (signal.aborted) return;
      failed.add(item.node.id);
      failures.push(`${canvasNodeTitle(item.node)}: ${errorMessage(cause)}`);
    } finally {
      completed.add(item.node.id);
    }
  };
  while (pending.size || running.size) {
    if (signal.aborted) return [];
    for (const [id, item] of pending) {
      if (running.size >= GROUP_GENERATION_CONCURRENCY) break;
      if (!item.dependencies.every((dependency) => completed.has(dependency))) continue;
      pending.delete(id);
      running.set(id, execute(item).finally(() => { running.delete(id); }));
    }
    // Refill a slot as soon as one node finishes, including newly ready dependents.
    await Promise.race(running.values());
  }
  return signal.aborted ? [] : failures;
}

/** Run and Ungroup over a selected group, below it when there's no room above. */
export function GroupCanvasToolbarOverlay({ node, nodes, canExecute, onExecute, onUngroup }: {
  node: Groupable;
  nodes: readonly Groupable[];
  canExecute: boolean;
  onExecute: () => void;
  onUngroup: () => void;
}) {
  const { y, zoom } = useViewport();
  const below = y + canvasAbsolutePosition(node, nodes).y * zoom < 70;
  return <NodeToolbar nodeId={node.id} isVisible position={below ? Position.Bottom : Position.Top} offset={10} className="asset-media-toolbar-panel nodrag nopan nowheel">
    <div className="asset-media-toolbar">
      <button className="asset-media-toolbar-button" type="button" disabled={!canExecute} onClick={onExecute}><Play size="md" /><span>{t("assetCanvas.executeGroup")}</span></button>
      <button className="asset-media-toolbar-button" type="button" onClick={onUngroup}><Layers3 size="md" /><span>{t("assetCanvas.ungroup")}</span></button>
    </div>
  </NodeToolbar>;
}

/** "Out of date" reads as a label, so it asks before it spends anything. */
export function RegenerateDialog({ nodes, nodeId, onClose, onConfirm }: {
  nodes: readonly AssetCanvasNode[];
  /** The node to run from; the dialog is closed without one. */
  nodeId?: string;
  onClose: () => void;
  onConfirm: (nodeId: string) => void;
}) {
  return <Dialog open={Boolean(nodeId)} onClose={onClose} size="sm"
    title={t("assetCanvas.regenerateTitle")} description={t("assetCanvas.regenerateDescription", { count: nodeId ? canvasChainRuns(nodes, nodeId) : 0 })}
    footer={<>
      <Button onClick={onClose}>{t("common.cancel")}</Button>
      <Button variant="primary" onClick={() => { if (nodeId) onConfirm(nodeId); }}>{t("assetCanvas.regenerateAction")}</Button>
    </>} />;
}

/** Images the batch run takes; the ones every image node and plugin reads. */
const BATCH_IMAGE_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/webp"]);

function isBatchImage(file: ProjectMedia): boolean {
  return file.mediaType === "image" && BATCH_IMAGE_TYPES.has(file.contentType ?? "");
}

/** Picks the images to run the chain after `sourceId` with, one copy each. */
export function BatchImagePicker({ projectId, nodes, sourceId, onClose, onPick }: {
  projectId: string;
  nodes: readonly AssetCanvasNode[];
  sourceId: string;
  onClose: () => void;
  onPick: (files: ProjectMedia[]) => void;
}) {
  const runs = canvasDownstream(nodes, sourceId).filter(canvasNodeRuns).length;
  return <MediaPicker title={t("assetCanvas.batchTitle")} projectId={projectId} accept={isBatchImage}
    multiple={{ min: 2, max: 10, action: (count) => t("assetCanvas.batchAction", { count, runs: count * runs }), onSubmit: onPick }}
    onClose={onClose} />;
}
