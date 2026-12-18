// Pure canvas layout, viewport, prompt-shortcut, and download-naming helpers (zero React/DOM dependencies).
import type { KeyEventLike } from "../keys.ts";
import { isComposing } from "../keys.ts";
import { pathName } from "../paths.ts";

export type CanvasMediaKind = "image" | "video" | "audio" | "model";

export interface CanvasViewport {
  x: number;
  y: number;
  zoom: number;
}

export const WIDTH = 240;
const MEDIA_MIN_WIDTH = 180;
const MEDIA_MAX_WIDTH = 360;
const MEDIA_MIN_HEIGHT = 150;
const MEDIA_MAX_HEIGHT = 340;
export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 2;
const MAX_SAVED_VIEWS = 80;

/** Parses an aspect ratio param such as `"16:9"` or `"3:4"`; returns undefined for `"adaptive"` or invalid values. */
function parseAspectRatio(value: unknown): number | undefined {
  if (typeof value !== "string" || !value || value === "adaptive") return undefined;
  const parts = value.split(":").map(Number);
  if (parts.length !== 2) return undefined;
  const [w, h] = parts;
  return w && h && Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 ? w / h : undefined;
}

/**
 * Computes adaptive MediaNode stage dimensions preserving visual area around `WIDTH×WIDTH`
 * while respecting min/max aspect bounds so landscape, portrait, and square assets feel balanced.
 */
export function fitMediaSize(aspectRatio = 1): { width: number; height: number } {
  const ratio = Number.isFinite(aspectRatio) && aspectRatio > 0 ? aspectRatio : 1;
  const area = WIDTH * WIDTH;
  let width = Math.sqrt(area * ratio);
  let height = width / ratio;
  if (width > MEDIA_MAX_WIDTH) {
    width = MEDIA_MAX_WIDTH;
    height = width / ratio;
  } else if (width < MEDIA_MIN_WIDTH) {
    width = MEDIA_MIN_WIDTH;
    height = width / ratio;
  }
  if (height > MEDIA_MAX_HEIGHT) {
    height = MEDIA_MAX_HEIGHT;
    width = height * ratio;
  } else if (height < MEDIA_MIN_HEIGHT) {
    height = MEDIA_MIN_HEIGHT;
    width = height * ratio;
  }
  width = Math.min(MEDIA_MAX_WIDTH, Math.max(MEDIA_MIN_WIDTH, width));
  height = Math.min(MEDIA_MAX_HEIGHT, Math.max(MEDIA_MIN_HEIGHT, height));
  return { width: Math.round(width), height: Math.round(height) };
}

/** Stage dimensions for a media node from recorded pixel dimensions, configured aspect ratio, or media kind default. */
export function mediaNodeSize(kind: CanvasMediaKind, dimensions?: { width: number; height: number }, aspectRatioParam?: unknown): { width: number; height: number } {
  if (kind === "audio") return fitMediaSize(16 / 9);
  if (kind === "model") return fitMediaSize(1);
  if (dimensions && dimensions.width > 0 && dimensions.height > 0) return fitMediaSize(dimensions.width / dimensions.height);
  const configured = parseAspectRatio(aspectRatioParam);
  if (configured !== undefined) return fitMediaSize(configured);
  return fitMediaSize(kind === "video" ? 16 / 9 : 1);
}

/** True when a keydown in a canvas prompt textarea should submit generation (`Enter` / `⌘+Enter`, guarded against IME and `Shift+Enter`). */
export function shouldSubmitCanvasPrompt(event: KeyEventLike & { shiftKey?: boolean; altKey?: boolean; defaultPrevented?: boolean }): boolean {
  return Boolean(!event.defaultPrevented && event.key === "Enter" && !event.shiftKey && !event.altKey && !isComposing(event));
}

/** The viewport after a pinch at `pointer`, keeping the point under it stationary (React Flow's pinch step). */
export function pinchedViewport(
  viewport: CanvasViewport,
  pointer: { x: number; y: number },
  wheel: { deltaY: number; deltaMode: number },
  { minZoom, maxZoom, mac }: { minZoom: number; maxZoom: number; mac: boolean },
): CanvasViewport {
  const delta = -wheel.deltaY * (wheel.deltaMode === 1 ? 0.05 : wheel.deltaMode ? 1 : 0.002) * (mac ? 10 : 1);
  const zoom = Math.min(maxZoom, Math.max(minZoom, viewport.zoom * 2 ** delta));
  const scale = zoom / viewport.zoom;
  return {
    x: pointer.x - (pointer.x - viewport.x) * scale,
    y: pointer.y - (pointer.y - viewport.y) * scale,
    zoom,
  };
}

/** Names a canvas media download from sanitized `node.title` + original file extension without renaming project files. */
export function canvasDownloadName(title: string | undefined, filePath: string): string {
  const originalName = pathName(filePath) || "asset";
  const extension = originalName.match(/\.[a-z0-9]{1,10}$/i)?.[0] ?? "";
  const stem = (raw: string) => {
    const clean = [...raw]
      .filter((ch) => {
        const code = ch.charCodeAt(0);
        return code >= 32 && code !== 127;
      })
      .join("")
      .replace(/[<>:"/\\|?*]/g, "")
      .trim();
    const withoutExt = extension && clean.toLowerCase().endsWith(extension.toLowerCase()) ? clean.slice(0, -extension.length) : clean;
    return withoutExt.replace(/^[.\s]+|[.\s]+$/g, "");
  };
  let name = stem(title ?? "") || stem(originalName) || "asset";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = `_${name}`;
  const encoder = new TextEncoder();
  let truncated = "";
  let bytes = encoder.encode(extension).length;
  for (const character of name) {
    bytes += encoder.encode(character).length;
    if (bytes > 200) break;
    truncated += character;
  }
  return `${truncated.replace(/[.\s]+$/g, "") || "asset"}${extension}`;
}

export type CanvasViewsRecord = Record<string, [number, number, number]>;

/** Parses a stored JSON map of per-board `[x, y, zoom]` entries, discarding corrupt or out-of-range values. */
export function parseCanvasViews(raw: string | null): CanvasViewsRecord {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const valid: CanvasViewsRecord = {};
    for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        Array.isArray(entry) &&
        entry.length === 3 &&
        typeof entry[0] === "number" &&
        typeof entry[1] === "number" &&
        typeof entry[2] === "number" &&
        Number.isFinite(entry[0]) &&
        Number.isFinite(entry[1]) &&
        Number.isFinite(entry[2]) &&
        entry[2] >= MIN_ZOOM &&
        entry[2] <= MAX_ZOOM
      ) {
        valid[key] = [entry[0], entry[1], entry[2]];
      }
    }
    return valid;
  } catch {
    return {};
  }
}

/** Inserts/updates a board's viewport in a bounded LRU map; returns undefined when unchanged or invalid. */
export function putCanvasView(current: CanvasViewsRecord, key: string, viewport: CanvasViewport, limit = MAX_SAVED_VIEWS): CanvasViewsRecord | undefined {
  if (!Number.isFinite(viewport.x) || !Number.isFinite(viewport.y) || !Number.isFinite(viewport.zoom)) return undefined;
  const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(viewport.zoom * 10_000) / 10_000));
  const x = Math.round(viewport.x * 10) / 10;
  const y = Math.round(viewport.y * 10) / 10;
  const prev = current[key];
  if (prev && prev[0] === x && prev[1] === y && prev[2] === zoom) return undefined;
  const next: CanvasViewsRecord = { ...current };
  delete next[key];
  next[key] = [x, y, zoom];
  const entries = Object.entries(next);
  return entries.length > limit ? Object.fromEntries(entries.slice(-limit)) : next;
}
