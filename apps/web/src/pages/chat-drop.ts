// Drag-and-drop, chat attachment, and clipboard helpers shared between plugin panels, the Assets panel, and the chat
// composer. Both sandboxed plugin iframes (via postMessage) and same-origin surfaces (such as the Assets panel) use
// pointer-event drags so they never conflict with Tauri's native OS file-drop handler.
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

export interface DropTarget {
  project: string;
  element: HTMLElement;
  onHover: (hovering: boolean) => void;
  onDrop: (item: ChatDropItem) => void;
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

interface PointerDrag extends ActiveDrag {
  ghost: HTMLElement;
  hovered?: DropTarget;
}

let pointerDrag: PointerDrag | undefined;
const dropTargets = new Set<DropTarget>();
let listening = false;

function ensureCleanupListeners() {
  if (listening || typeof window === "undefined") return;
  listening = true;
  window.addEventListener("blur", () => endPointerDrag(undefined, undefined, undefined, true));
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && pointerDrag) endPointerDrag(undefined, undefined, undefined, true);
  });
}

export function registerDropTarget(target: DropTarget): () => void {
  dropTargets.add(target);
  return () => {
    if (pointerDrag?.hovered === target) {
      target.onHover(false);
      pointerDrag.hovered = undefined;
    }
    dropTargets.delete(target);
  };
}

/** Starts a pointer-driven drag after a 6 px move threshold (so clicks still open the tile normally). */
export function beginPointerDrag(down: { button: number; clientX: number; clientY: number }, item: ChatDropItem, project: string | undefined, owner: unknown): void {
  if (down.button !== 0) return;
  const startX = down.clientX;
  const startY = down.clientY;
  let started = false;
  const onMove = (event: PointerEvent) => {
    if (!started) {
      if (Math.hypot(event.clientX - startX, event.clientY - startY) < 6) return;
      started = true;
      startPointerDrag(item, project, owner, event.clientX, event.clientY);
      return;
    }
    movePointerDrag(owner, event.clientX, event.clientY);
  };
  const cleanup = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onCancel);
    window.removeEventListener("blur", onCancel);
    window.removeEventListener("keydown", onKey);
  };
  const suppressClick = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
  };
  const onUp = (event: PointerEvent) => {
    cleanup();
    if (!started) return;
    endPointerDrag(owner, event.clientX, event.clientY);
    window.addEventListener("click", suppressClick, { capture: true, once: true });
    requestAnimationFrame(() => window.removeEventListener("click", suppressClick, { capture: true }));
  };
  const onCancel = () => {
    cleanup();
    if (started) endPointerDrag(owner, undefined, undefined, true);
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape") onCancel();
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onCancel);
  window.addEventListener("blur", onCancel);
  window.addEventListener("keydown", onKey);
}

function hitTarget(x: number, y: number, project?: string): DropTarget | undefined {
  const top = document.elementFromPoint(x, y);
  for (const target of dropTargets) {
    if (project && target.project !== project) continue;
    if (!target.element.isConnected) continue;
    const rect = target.element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) continue;
    if (top && (top === target.element || target.element.contains(top))) return target;
  }
  return undefined;
}

function makeGhost(item: ChatDropItem): HTMLElement {
  const ghost = document.createElement("div");
  Object.assign(ghost.style, {
    position: "fixed",
    left: "0",
    top: "0",
    zIndex: "9999",
    pointerEvents: "none",
    display: "inline-flex",
    alignItems: "center",
    gap: "8px",
    maxWidth: "220px",
    padding: "6px 10px",
    borderRadius: "10px",
    background: "var(--color-surface-raised)",
    color: "var(--color-text)",
    boxShadow: "var(--shadow-float)",
    fontSize: "var(--text-sm, 12px)",
    fontFamily: "var(--font-sans, system-ui)",
    opacity: "0.94",
    willChange: "transform",
  });
  if (item.imageUrl) {
    const img = document.createElement("img");
    img.src = item.imageUrl;
    img.alt = "";
    Object.assign(img.style, { width: "28px", height: "28px", flex: "none", borderRadius: "4px", objectFit: "contain", imageRendering: "pixelated" });
    ghost.append(img);
  }
  const label = document.createElement("span");
  label.textContent = item.name;
  Object.assign(label.style, { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" });
  ghost.append(label);
  return ghost;
}

function positionPointerDrag(drag: PointerDrag, x: number, y: number) {
  drag.ghost.style.transform = `translate3d(${Math.round(x + 12)}px, ${Math.round(y + 12)}px, 0)`;
  const next = hitTarget(x, y, drag.project);
  if (next !== drag.hovered) {
    drag.hovered?.onHover(false);
    next?.onHover(true);
    drag.hovered = next;
  }
}

export function startPointerDrag(item: ChatDropItem, project: string | undefined, owner: unknown, x: number, y: number): void {
  ensureCleanupListeners();
  endPointerDrag(undefined, undefined, undefined, true);
  const ghost = makeGhost(item);
  document.body.append(ghost);
  document.body.style.cursor = "grabbing";
  pointerDrag = { item, ...(project ? { project } : {}), owner, ghost };
  positionPointerDrag(pointerDrag, x, y);
}

export function movePointerDrag(owner: unknown, x: number, y: number): void {
  if (!pointerDrag || pointerDrag.owner !== owner) return;
  positionPointerDrag(pointerDrag, x, y);
}

export function endPointerDrag(owner?: unknown, x?: number, y?: number, cancelled = false): void {
  if (!pointerDrag) return;
  if (owner !== undefined && pointerDrag.owner !== owner) return;
  const finished = pointerDrag;
  pointerDrag = undefined;
  finished.ghost.remove();
  document.body.style.cursor = "";
  finished.hovered?.onHover(false);
  if (!cancelled && typeof x === "number" && typeof y === "number") {
    hitTarget(x, y, finished.project)?.onDrop(finished.item);
  }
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
