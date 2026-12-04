import type { AssetCanvasCoverSource } from "../shared/asset-canvas-cover.js";
import type { AssetCanvasFlowNode } from "./asset-canvas-flow.js";
import { AssetDialogShell, AssetMedia, type AssetMediaType } from "./asset-gallery.js";
import { Copy, Download, FolderPlus } from "./icons.js";
import { t } from "./i18n.js";
import type { CanvasMedia } from "./media-assets.js";
import { useWorkspaceAssetUrl } from "./use-workspace-asset-url.js";
import type { VideoTrim } from "./video-trim.js";
import { VideoTrimmer } from "./video-trimmer.js";

/** A canvas node's file as the board editors show it full size, and the cover made from one. */
export interface ViewableCanvasAsset {
  /** The node the viewer was opened from. */
  nodeId: string;
  assetId: string;
  mediaType: Exclude<AssetMediaType, "audio">;
}

export function viewableCanvasAsset(node: AssetCanvasFlowNode): ViewableCanvasAsset | undefined {
  const assetId = node.data.assetId;
  if (!assetId) return undefined;
  const nodeId = node.id;
  if (node.type === "image") return { nodeId, assetId, mediaType: "image" };
  if (node.type === "video") return { nodeId, assetId, mediaType: "video" };
  if (node.type === "model-3d" || node.type === "animate-3d") return { nodeId, assetId, mediaType: "model" };
  const mediaType = node.data.mediaType;
  return node.type === "asset" && mediaType && mediaType !== "audio" ? { nodeId, assetId, mediaType } : undefined;
}

export function CanvasAssetViewer({ asset, name, onDownload, onCopyImage, onSendToProject, onClose, trimmer }: {
  asset: ViewableCanvasAsset;
  name: string;
  onDownload: (name: string) => void;
  onCopyImage?: () => void;
  onSendToProject: (name: string) => void;
  onClose: () => void;
  /** Shows a video with handles to trim it, saving the kept part as a new video. */
  trimmer?: { loadSource: () => Promise<Blob>; onSave: (video: Blob, trim: VideoTrim) => Promise<void> };
}) {
  const preview = useWorkspaceAssetUrl(undefined, "", 0, asset.assetId);
  // React Flow ignores key presses inside .nokey, so Backspace/Delete here never removes the node behind the dialog.
  return <div className="nokey">
    <AssetDialogShell
      title={name}
      labelledBy="canvas-asset-viewer-title"
      headerActions={<>
        <button type="button" title={t("assetCanvas.addToProject")} aria-label={t("assetCanvas.addNameToProject", { name })} onClick={() => onSendToProject(name)}><FolderPlus size="md" /></button>
        {onCopyImage ? <button type="button" title={t("imageViewer.copy")} aria-label={t("assetCanvas.copyImageName", { name })} onClick={onCopyImage}><Copy size="md" /></button> : null}
        <button type="button" title={t("assetCanvas.download")} aria-label={t("assetCanvas.downloadName", { name })} onClick={() => onDownload(name)}><Download size="md" /></button>
      </>}
      onClose={onClose}
      preview={preview.url
        ? trimmer && asset.mediaType === "video"
          ? <VideoTrimmer key={asset.assetId} url={preview.url} label={name} loadSource={trimmer.loadSource} onSave={trimmer.onSave} />
          : <AssetMedia type={asset.mediaType} url={preview.url} label={name} />
        : <span className="library-dialog-state">{preview.error ? t("assetCanvas.assetUnavailable") : t("assetCanvas.loadingAsset")}</span>}
      footer={null}
    />
  </div>;
}

/** The project cover made from a board's image or video, as WebP; undefined for an SVG or a file it can't show. */
export async function projectCoverBlob(source: AssetCanvasCoverSource, assets: CanvasMedia[], content: (asset: CanvasMedia) => Promise<Blob>): Promise<Blob | undefined> {
  const asset = assets.find((candidate) => candidate.id === source.assetId);
  if (!asset || (asset.mediaType !== "image" && asset.mediaType !== "video") || asset.contentType === "image/svg+xml" || asset.name.toLowerCase().endsWith(".svg")) return undefined;
  return mediaBlobToWebP(await content(asset), asset.mediaType);
}

async function mediaBlobToWebP(blob: Blob, mediaType: "image" | "video"): Promise<Blob | undefined> {
  if (mediaType === "image") {
    const image = await createImageBitmap(blob);
    try {
      return bitmapToWebP(image);
    } finally {
      image.close();
    }
  }
  const url = URL.createObjectURL(blob);
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "metadata";
  video.src = url;
  try {
    await new Promise<void>((resolve, reject) => {
      video.addEventListener("loadeddata", () => resolve(), { once: true });
      video.addEventListener("error", () => reject(new Error(t("assetCanvas.videoCoverFailed"))), { once: true });
      video.load();
    });
    video.currentTime = 0;
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
      await new Promise<void>((resolve) => video.addEventListener("seeked", () => resolve(), { once: true }));
    }
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext("2d")?.drawImage(video, 0, 0);
    return canvasToWebP(canvas);
  } finally {
    URL.revokeObjectURL(url);
    video.remove();
  }
}

function bitmapToWebP(image: ImageBitmap): Promise<Blob | undefined> {
  const canvas = document.createElement("canvas");
  const width = Math.min(800, image.width);
  canvas.width = width;
  canvas.height = Math.max(1, Math.round(image.height * width / image.width));
  canvas.getContext("2d")?.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvasToWebP(canvas);
}

function canvasToWebP(canvas: HTMLCanvasElement): Promise<Blob | undefined> {
  return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob ?? undefined), "image/webp", 0.8));
}
