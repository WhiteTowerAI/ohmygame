// Shared helpers for shareable SVG cards (usage cards and published game posters):
// font stack, Unicode-safe initials/truncation, width-aware text fitting, decoded data-URL image loading,
// 2x PNG rasterization, and copy/save action hook.
import { type RefObject, useEffect, useState } from "react";
import { canCopyImage, canvasToPng, writePngClipboard } from "./clipboard.ts";
import { download } from "./download.ts";
import { useToast } from "./ui/index.ts";

export const CARD_FONT =
  '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Segoe UI", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';

export type ImageDataStatus =
  | { status: "absent"; dataUrl?: undefined }
  | { status: "loading"; dataUrl?: undefined }
  | { status: "ready"; dataUrl: string }
  | { status: "error"; dataUrl?: undefined };

/** Code-point-safe initials (never splits UTF-16 surrogate pairs like emoji). */
export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    const first = [...parts[0]!][0] ?? "";
    const second = [...parts[1]!][0] ?? "";
    return `${first}${second}`.toUpperCase();
  }
  return [...(parts[0] ?? "?")].slice(0, 2).join("").toUpperCase();
}

export function truncate(value: string, length: number): string {
  const chars = [...value];
  return chars.length <= length ? value : `${chars.slice(0, length - 1).join("")}…`;
}

const WIDE_CHAR = /[\u1100-\u115f\u2e80-\u9fff\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/;

/** Fits text within `maxWidth` px in an SVG by measuring with canvas when available (falling back to CJK-aware units). */
export function fitSvgText(value: string, maxWidth: number, fontSize: number, fontWeight: number | string = 400, fontFamily = CARD_FONT): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  const measure = createMeasurer(fontSize, fontWeight, fontFamily);
  if (measure(trimmed) <= maxWidth) return trimmed;
  const chars = [...trimmed];
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (measure(`${chars.slice(0, mid).join("")}…`) <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? `${chars.slice(0, lo).join("").trimEnd()}…` : "…";
}

let measureCtx: CanvasRenderingContext2D | null | undefined;
function createMeasurer(fontSize: number, fontWeight: number | string, fontFamily: string): (text: string) => number {
  if (measureCtx === undefined && typeof document !== "undefined") {
    measureCtx = document.createElement("canvas").getContext("2d");
  }
  const ctx = measureCtx;
  if (ctx) {
    ctx.font = `${fontWeight} ${fontSize}px ${fontFamily}`;
    return (text) => ctx.measureText(text).width;
  }
  return (text) => {
    let width = 0;
    for (const ch of text) width += WIDE_CHAR.test(ch) ? fontSize : fontSize * 0.6;
    return width;
  };
}

/** Fetches and decodes an image as a data URL so exported SVGs never taint the canvas or silently drop a loading image. */
export function useImageDataUrl(url: string | undefined, active = true): ImageDataStatus {
  const [state, setState] = useState<{ url?: string; result: ImageDataStatus }>(() => ({
    url: active ? url : undefined,
    result: active && url ? { status: "loading" } : { status: "absent" },
  }));

  useEffect(() => {
    if (!active || !url) {
      setState({ url: undefined, result: { status: "absent" } });
      return;
    }
    let live = true;
    setState({ url, result: { status: "loading" } });
    fetch(url)
      .then((res) => (res.ok ? res.blob() : Promise.reject(new Error("unavailable"))))
      .then(
        (blob) =>
          new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(blob);
          }),
      )
      .then(async (encoded) => {
        const probe = new Image();
        probe.decoding = "async";
        probe.src = encoded;
        await probe.decode();
        return encoded;
      })
      .then((encoded) => live && setState({ url, result: { status: "ready", dataUrl: encoded } }))
      .catch(() => live && setState({ url, result: { status: "error" } }));
    return () => {
      live = false;
    };
  }, [url, active]);

  if (!active || !url) return { status: "absent" };
  if (state.url !== url) return { status: "loading" };
  return state.result;
}

/** Rasterizes a self-contained SVG element to a PNG blob at `scale` (e.g. 2 for Retina). */
export async function svgToPng(svg: SVGSVGElement, scale: number): Promise<Blob> {
  const width = Number(svg.getAttribute("width"));
  const height = Number(svg.getAttribute("height"));
  const markup = new XMLSerializer().serializeToString(svg);
  const image = new Image();
  image.decoding = "async";
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas is unavailable");
  context.scale(scale, scale);
  context.drawImage(image, 0, 0, width, height);
  return canvasToPng(canvas);
}

/** Shared copy-to-clipboard and download-PNG workflow for vector SVG share cards. */
export function useCardExport(
  svgRef: RefObject<SVGSVGElement | null>,
  filename: string,
  messages: { copied: string; copyFailed?: string; failed: string },
) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const canCopy = canCopyImage();

  const toPng = (): Promise<Blob> => {
    if (!svgRef.current) return Promise.reject(new Error("No card"));
    return svgToPng(svgRef.current, 2);
  };

  const copyImage = async () => {
    if (!canCopy) return;
    setBusy(true);
    try {
      await writePngClipboard(toPng());
      toast({ title: messages.copied, tone: "success" });
    } catch {
      toast({ title: messages.copyFailed ?? messages.failed, tone: "danger" });
    } finally {
      setBusy(false);
    }
  };

  const saveImage = async () => {
    setBusy(true);
    try {
      download(await toPng(), filename);
    } catch {
      toast({ title: messages.failed, tone: "danger" });
    } finally {
      setBusy(false);
    }
  };

  return { busy, canCopy, copyImage, saveImage };
}
