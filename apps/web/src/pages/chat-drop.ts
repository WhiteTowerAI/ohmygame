// Drag-and-drop, chat attachment, and clipboard helpers shared between plugin panels, the Assets panel, and the chat
// composer. Sandboxed plugin iframes have an opaque origin, so they can't attach File objects to dataTransfer or write
// images to the clipboard directly: the host page tracks the active drag payload and handles clipboard writes on their
// behalf after validating the payload.

import { copyText } from "../clipboard.ts";

export interface ChatDropItem {
  /** Filename or display name, e.g. "red-dragon-42@4x.png" or "Low Poly Tree". */
  name: string;
  /** Image data URL (`data:image/...;base64,...`) or same-origin `/v1/file?...` URL to attach as a picture File. */
  imageUrl?: string;
  /** Same-origin `/v1/file?...` URL for non-image project files dragged from the Assets panel. */
  fileUrl?: string;
  /** Optional text inserted into the chat box (e.g. a model reference or project path). */
  text?: string;
}

const IMAGE_DATA_URL = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/;
const MAX_DATA_URL_LENGTH = 10 * 1024 * 1024;
const MAX_TEXT_LENGTH = 2_000;
const MAX_COPY_TEXT_LENGTH = 10_000;

interface ActiveDrag {
  item: ChatDropItem;
  project?: string;
  owner: unknown;
}

let activeDrag: ActiveDrag | undefined;
let listening = false;

function ensureDragEndCleanup() {
  if (listening || typeof window === "undefined") return;
  listening = true;
  window.addEventListener("dragend", () => {
    activeDrag = undefined;
  });
}

export function setActiveDrag(item: ChatDropItem | undefined, project: string | undefined, owner: unknown): void {
  ensureDragEndCleanup();
  activeDrag = item ? { item, ...(project ? { project } : {}), owner } : undefined;
}

export function clearActiveDrag(owner?: unknown): void {
  if (!activeDrag) return;
  if (owner === undefined || activeDrag.owner === owner) activeDrag = undefined;
}

export function getActiveDrag(project?: string): ChatDropItem | undefined {
  if (!activeDrag) return undefined;
  if (activeDrag.project && project && activeDrag.project !== project) return undefined;
  return activeDrag.item;
}

function safeFileName(name: string, fallbackExt?: string): string {
  const cleaned = name
    .replace(/[\p{Cc}/\\:*?"<>|]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  const base = cleaned || "attachment";
  return fallbackExt && !/\.[a-z0-9]{2,5}$/i.test(base) ? `${base}.${fallbackExt}` : base;
}

function decodeImageDataUrl(url: string): { mime: string; bytes: Uint8Array<ArrayBuffer> } | undefined {
  if (url.length > MAX_DATA_URL_LENGTH) return undefined;
  const match = IMAGE_DATA_URL.exec(url);
  if (!match) return undefined;
  const [, mime, base64] = match;
  try {
    const raw = atob(base64!);
    const bytes = new Uint8Array(new ArrayBuffer(raw.length));
    for (let index = 0; index < raw.length; index++) bytes[index] = raw.charCodeAt(index);
    return { mime: mime!, bytes };
  } catch {
    return undefined;
  }
}

/** Validates an untrusted drag/attach payload coming from a sandboxed plugin iframe. */
export function parsePluginDropItem(raw: unknown): ChatDropItem | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name.trim().slice(0, 200) : "";
  const imageUrl = typeof record.imageUrl === "string" && record.imageUrl.length <= MAX_DATA_URL_LENGTH && IMAGE_DATA_URL.test(record.imageUrl) ? record.imageUrl : undefined;
  const text = typeof record.text === "string" && record.text.trim() ? record.text.trim().slice(0, MAX_TEXT_LENGTH) : undefined;
  if (!imageUrl && !text) return undefined;
  return { name: name || "item", ...(imageUrl ? { imageUrl } : {}), ...(text ? { text } : {}) };
}

function isSameOriginFileUrl(url: string): boolean {
  try {
    const parsed = new URL(url, location.href);
    return parsed.origin === location.origin && parsed.pathname.startsWith("/v1/");
  } catch {
    return false;
  }
}

/** Turns a ChatDropItem into browser File objects (for images/files) and optional composer text. */
export async function dropItemToComposer(item: ChatDropItem): Promise<{ files: File[]; text?: string }> {
  const files: File[] = [];
  if (item.imageUrl) {
    const decoded = decodeImageDataUrl(item.imageUrl);
    if (decoded) {
      const ext = decoded.mime.split("/")[1]?.replace("jpeg", "jpg") ?? "png";
      files.push(new File([decoded.bytes], safeFileName(item.name, ext), { type: decoded.mime }));
    } else if (isSameOriginFileUrl(item.imageUrl)) {
      const response = await fetch(item.imageUrl);
      if (!response.ok) throw new Error(`Couldn't read ${item.name}`);
      const blob = await response.blob();
      const type = blob.type || "image/png";
      files.push(new File([blob], safeFileName(item.name, type.split("/")[1] ?? "png"), { type }));
    }
  } else if (item.fileUrl && isSameOriginFileUrl(item.fileUrl)) {
    const response = await fetch(item.fileUrl);
    if (!response.ok) throw new Error(`Couldn't read ${item.name}`);
    const blob = await response.blob();
    files.push(new File([blob], safeFileName(item.name), { type: blob.type || "application/octet-stream" }));
  }
  return { files, ...(item.text ? { text: item.text } : {}) };
}

/** Copies validated image data URL or text to the system clipboard on behalf of a sandboxed plugin iframe. */
export async function copyFromPlugin(raw: unknown): Promise<void> {
  if (!raw || typeof raw !== "object") throw new Error("Nothing to copy");
  const record = raw as Record<string, unknown>;
  if (typeof record.imageUrl === "string") {
    const decoded = decodeImageDataUrl(record.imageUrl);
    if (!decoded) throw new Error("Only PNG, JPEG, WebP, or GIF images can be copied");
    if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) throw new Error("Copying images isn't supported in this browser");
    let blob: Blob = new Blob([decoded.bytes], { type: decoded.mime });
    // ClipboardItem reliably accepts image/png across WebKit and Chromium.
    if (decoded.mime !== "image/png") {
      const bitmap = await createImageBitmap(blob);
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
      bitmap.close();
      blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((out) => (out ? resolve(out) : reject(new Error("Couldn't encode PNG"))), "image/png"));
    }
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    return;
  }
  if (typeof record.text === "string" && record.text.length <= MAX_COPY_TEXT_LENGTH) {
    if (!(await copyText(record.text))) throw new Error("Couldn't write to the clipboard");
    return;
  }
  throw new Error("Nothing to copy");
}
