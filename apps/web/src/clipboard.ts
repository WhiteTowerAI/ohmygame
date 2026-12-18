// Copying text and pasting native files from Finder / File Explorer in the desktop shell. A phone reaches the
// engine over the network by plain http, where browsers give a page no navigator.clipboard, so there it copies
// through a selected text area.
import { type ClipboardEvent, useCallback, useEffect, useRef, useState } from "react";
import { inShell, shellInvoke } from "./appearance.ts";
import { type DroppedEntry } from "./file-drop.ts";

/** Reads files and folders copied in Finder / Explorer as local disk entries via the desktop shell. */
async function readDesktopClipboardEntries(): Promise<DroppedEntry[]> {
  const raw = await shellInvoke("read_clipboard_files");
  return Array.isArray(raw) ? (raw as DroppedEntry[]) : [];
}

type PasteEventLike = Pick<ClipboardEvent<HTMLElement> | globalThis.ClipboardEvent, "clipboardData" | "target" | "preventDefault">;

export interface PasteFileHandlers {
  /** Files from the browser clipboard (e.g. screenshots or browser/phone file paste). */
  onFiles: (files: File[]) => void;
  /** Local disk files and folders copied in Finder / Explorer in the desktop shell (same shape as `useFileDrop`). */
  onNative: (entries: DroppedEntry[]) => void;
  onError?: (message: string) => void;
  /** Runs when no OS files were pasted (e.g. canvas in-app node paste), returning true if handled synchronously. */
  onFallback?: () => boolean | void;
}

/**
 * Handles file paste in composers and the canvas:
 * - Ordinary text paste (no Files / text/uri-list in `clipboardData` and non-empty plain text) is never intercepted
 *   in composers, so native selection, caret, and Undo work synchronously with zero IPC delay.
 * - When `clipboardData` may carry files (Finder/Explorer copy or screenshot) in the desktop shell, reads native
 *   disk entries first so videos, large files, non-images (`.wav`, `.glb`), and folders attach directly by disk path
 *   without base64 IPC limits or HTTP uploads; in-memory screenshots fall back to `clipboardData.files`.
 */
export function handlePasteFiles(event: PasteEventLike, { onFiles, onNative, onError, onFallback }: PasteFileHandlers): void {
  const clipboard = event.clipboardData;
  const webFiles = clipboard ? [...clipboard.files] : [];
  if (!inShell()) {
    if (webFiles.length) {
      event.preventDefault();
      onFiles(webFiles);
      return;
    }
    if (onFallback?.()) event.preventDefault();
    return;
  }
  const plain = clipboard?.getData("text/plain") ?? "";
  const types = clipboard ? [...clipboard.types] : [];
  const mightHaveFiles = webFiles.length > 0 || types.includes("Files") || types.includes("text/uri-list") || !plain;
  if (!mightHaveFiles) {
    if (onFallback?.()) event.preventDefault();
    return;
  }
  const target = event.target as HTMLElement | null;
  event.preventDefault();
  void readDesktopClipboardEntries().then(
    (entries) => {
      if (entries.length) {
        onNative(entries);
        return;
      }
      if (webFiles.length) {
        onFiles(webFiles);
        return;
      }
      if (onFallback) {
        onFallback();
        return;
      }
      if (plain && target && target.isConnected && document.activeElement === target) {
        document.execCommand("insertText", false, plain);
      }
    },
    (cause) => {
      if (onError) onError(cause instanceof Error ? cause.message : String(cause));
    },
  );
}

/** Whether the browser exposes the async image ClipboardItem API in this context. */
export function canCopyImage(): boolean {
  return typeof window !== "undefined" && window.isSecureContext && typeof ClipboardItem !== "undefined" && typeof navigator.clipboard?.write === "function";
}

function canvasToPng(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((out) => (out ? resolve(out) : reject(new Error("Couldn't encode PNG"))), "image/png");
  });
}

/** Converts an image Blob (JPEG, WebP, GIF, SVG, etc.) to PNG for cross-browser `ClipboardItem` compatibility. */
export async function imageBlobToPng(blob: Blob): Promise<Blob> {
  if (blob.type === "image/png") return blob;
  const canvas = document.createElement("canvas");
  if (blob.type !== "image/svg+xml" && typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(blob);
      try {
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("no 2d context");
        ctx.drawImage(bitmap, 0, 0);
      } finally {
        bitmap.close();
      }
      return await canvasToPng(canvas);
    } catch {
      // Fall through to HTMLImageElement decoding.
    }
  }
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("image load failed"));
      el.src = objectUrl;
    });
    canvas.width = img.naturalWidth || img.width || 512;
    canvas.height = img.naturalHeight || img.height || 512;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("no 2d context");
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return await canvasToPng(canvas);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/** Fetches an image URL and returns a PNG Blob suitable for `ClipboardItem({ "image/png": ... })`. */
export async function fetchImageAsPng(url: string): Promise<Blob> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return imageBlobToPng(await response.blob());
}

/**
 * Copies an image URL to the system clipboard as PNG (passing the Promise synchronously into `ClipboardItem` so
 * Safari/WebKit keeps the user gesture, with resolved-blob and URL-text fallbacks).
 */
export async function copyImageUrl(url: string): Promise<"image" | "url" | false> {
  if (canCopyImage()) {
    const pngPromise = fetchImageAsPng(url);
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": pngPromise })]);
      return "image";
    } catch {
      try {
        const blob = await pngPromise;
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
        return "image";
      } catch {
        // Fall through to URL fallback.
      }
    }
  }
  return (await copyText(new URL(url, location.href).href)) ? "url" : false;
}

/** Whether the text was copied. */
export async function copyText(text: string): Promise<boolean> {
  if (window.isSecureContext && navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Refused (the page lost focus, say): try the old way.
    }
  }
  const focused = document.activeElement as HTMLElement | null;
  const area = document.createElement("textarea");
  area.value = text;
  area.readOnly = true;
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  // iOS selects a text area's text only by range.
  area.setSelectionRange(0, text.length);
  let copied = false;
  try {
    copied = document.execCommand("copy");
  } catch {
    copied = false;
  }
  area.remove();
  focused?.focus();
  return copied;
}

/** Tracks copy confirmation state with a single cancelable timer (clears on re-copy or unmount). */
export function useCopied<K = boolean>(delay = 1500) {
  const [copied, setCopied] = useState<K | undefined>(undefined);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = useCallback(
    async (text: string, key: K = true as K): Promise<boolean> => {
      if (!(await copyText(text))) return false;
      clearTimeout(timer.current);
      setCopied(key);
      timer.current = window.setTimeout(() => setCopied(undefined), delay);
      return true;
    },
    [delay],
  );
  return { copied, copy };
}
