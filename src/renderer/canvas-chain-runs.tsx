import type { AssetCanvasNode } from "../shared/contracts.js";
import { canvasChainRuns, canvasDownstream, canvasNodeRuns } from "../shared/canvas-chains.js";
import { MediaPicker, type ProjectMedia } from "./media-picker.js";
import { Button, Dialog } from "./ui/index.js";
import { t } from "./i18n.js";

/** Running a chain again from a node, and running it once per picked image: what both editors ask first. */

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
