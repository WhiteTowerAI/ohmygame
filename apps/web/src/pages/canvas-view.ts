// Pure canvas layout, viewport, prompt-shortcut, and download-naming helpers (zero React/DOM dependencies).
import type { KeyEventLike } from "../keys.ts";
import { isComposing } from "../keys.ts";
import { pathName } from "../paths.ts";

export type CanvasMediaKind = "image" | "video" | "audio" | "model";
export type GenerationMediaKind = "image" | "video" | "3d" | "audio";

export interface ModelRef {
  provider: string;
  id: string;
}

/** One of a model's settings, as its JSON Schema: the canvas offers choices, numbers and switches. */
export interface Setting {
  type?: string;
  title?: string;
  enum?: unknown[];
  anyOf?: { const?: unknown; title?: string }[];
  minimum?: number;
  maximum?: number;
  default?: unknown;
  required?: boolean;
}

export interface ModelSchemaLike {
  provider: string;
  id: string;
  settings: Record<string, Setting>;
  default?: boolean;
}

export interface RememberedGenerationSettings {
  model?: ModelRef;
  params?: Record<string, unknown>;
}

/** Where a node keeps a setting: the old app's name for how long, the input's own name for the rest. */
export const paramOf = (key: string) => (key === "seconds" ? "duration" : key);

/** How the canvas offers a setting, or nothing for one it can't (text, lists). */
export function shapeOf(setting: Setting): { choices: { value: string | number; label: string }[] } | "number" | "switch" | undefined {
  const choices = setting.enum?.map((value) => ({ value, label: String(value) })) ?? setting.anyOf?.map((option) => ({ value: option.const, label: option.title ?? String(option.const) }));
  if (choices?.every((choice) => typeof choice.value === "string" || typeof choice.value === "number")) return { choices: choices as { value: string | number; label: string }[] };
  if (setting.type === "boolean") return "switch";
  if (setting.type === "number" || setting.type === "integer") return "number";
  return undefined;
}

/** Next value when a single-select choice chip list changes; returns `null` to clear an optional setting (not required and no default), or `undefined` when unchanged. */
export function nextChoiceSettingValue(
  setting: Setting,
  choices: readonly { value: string | number; label: string }[],
  current: unknown,
  picked: readonly string[],
): string | number | null | undefined {
  if (picked.length === 0) return !setting.required && setting.default === undefined && current !== undefined ? null : undefined;
  const choice = choices.find((option) => String(option.value) === picked.at(-1));
  return choice && choice.value !== current ? choice.value : undefined;
}

/** Filters remembered generation params strictly to keys and values supported by `settings`. */
export function filterParamsForSettings(
  params: Record<string, unknown> | undefined,
  settings: Record<string, Setting>,
): Record<string, unknown> {
  if (!params) return {};
  const valid: Record<string, unknown> = {};
  for (const [schemaKey, setting] of Object.entries(settings)) {
    const paramKey = paramOf(schemaKey);
    const value = params[paramKey];
    if (value === undefined || value === null) continue;
    const shape = shapeOf(setting);
    if (!shape) continue;
    if (typeof shape === "object") {
      if (shape.choices.some((choice) => choice.value === value)) valid[paramKey] = value;
    } else if (shape === "switch") {
      if (typeof value === "boolean") valid[paramKey] = value;
    } else if (typeof value === "number" && Number.isFinite(value)) {
      if (setting.type === "integer" && !Number.isInteger(value)) continue;
      if (setting.minimum !== undefined && value < setting.minimum) continue;
      if (setting.maximum !== undefined && value > setting.maximum) continue;
      valid[paramKey] = value;
    }
  }
  return valid;
}

/**
 * Resolves remembered model & params against the currently available models for a kind.
 * Applies `remembered.model` only if still offered, and filters `params` strictly against the target model's schema.
 */
export function resolveRememberedGeneration(
  remembered: RememberedGenerationSettings | undefined,
  available: readonly ModelSchemaLike[],
  defaultOff = false,
): RememberedGenerationSettings {
  if (!remembered || !available.length) return {};
  if (remembered.model) {
    const matched = available.find((model) => model.provider === remembered.model!.provider && model.id === remembered.model!.id);
    if (matched) {
      const params = filterParamsForSettings(remembered.params, matched.settings);
      return {
        model: { provider: matched.provider, id: matched.id },
        ...(Object.keys(params).length ? { params } : {}),
      };
    }
  }
  const fallback = defaultOff ? undefined : available.find((model) => model.default);
  if (!fallback) return {};
  const params = filterParamsForSettings(remembered.params, fallback.settings);
  return Object.keys(params).length ? { params } : {};
}

/** Session memory of the user's last-chosen generation model & parameters per media kind. */
export class GenerationMemory {
  private readonly byKind = new Map<GenerationMediaKind, RememberedGenerationSettings>();

  remember(kind: GenerationMediaKind, next: RememberedGenerationSettings): void {
    const model = next.model?.provider && next.model?.id ? { provider: next.model.provider, id: next.model.id } : undefined;
    const cleaned: Record<string, unknown> = {};
    if (next.params) {
      for (const [key, value] of Object.entries(next.params)) {
        if (value !== undefined && value !== null) cleaned[key] = value;
      }
    }
    const hasParams = Object.keys(cleaned).length > 0;
    if (!model && !hasParams) {
      this.byKind.delete(kind);
      return;
    }
    this.byKind.set(kind, {
      ...(model ? { model } : {}),
      ...(hasParams ? { params: cleaned } : {}),
    });
  }

  get(kind: GenerationMediaKind): RememberedGenerationSettings | undefined {
    const entry = this.byKind.get(kind);
    if (!entry) return undefined;
    return {
      ...(entry.model ? { model: { ...entry.model } } : {}),
      ...(entry.params ? { params: { ...entry.params } } : {}),
    };
  }

  kinds(): GenerationMediaKind[] {
    return [...this.byKind.keys()];
  }

  resolve(kind: GenerationMediaKind, available: readonly ModelSchemaLike[], defaultOff = false): RememberedGenerationSettings {
    return resolveRememberedGeneration(this.byKind.get(kind), available, defaultOff);
  }

  clear(): void {
    this.byKind.clear();
  }
}

export const FOLDER_DROP_CONFIRM_FILES = 12;
export const FOLDER_DROP_CONFIRM_BYTES = 50 * 1024 * 1024;

export interface DropSizeEntry {
  /** Byte size of the file (or aggregated bytes of a folder). */
  size?: number;
  /** Number of files represented by this entry (defaults to 1). */
  count?: number;
  /** True when this entry came from a dropped folder. */
  folder?: boolean;
}

/** Counts total files, total bytes, and whether any dropped entry is a folder. */
export function summarizeFolderDrop(entries: readonly DropSizeEntry[]): { count: number; bytes: number; hasFolder: boolean } {
  let count = 0;
  let bytes = 0;
  let hasFolder = false;
  for (const entry of entries) {
    const itemCount = entry.count !== undefined && Number.isFinite(entry.count) && entry.count >= 0 ? Math.trunc(entry.count) : 1;
    const itemBytes = entry.size !== undefined && Number.isFinite(entry.size) && entry.size > 0 ? entry.size : 0;
    count += itemCount;
    bytes += itemBytes;
    if (entry.folder === true) hasFolder = true;
  }
  return { count, bytes, hasFolder };
}

/**
 * True when a dropped batch should prompt before importing: more than 12 files, or over 50 MB across
 * a folder drop or multi-file batch (a single large non-folder file imports directly without nagging).
 */
export function shouldConfirmFolderDrop(entries: readonly DropSizeEntry[]): boolean {
  const { count, bytes, hasFolder } = summarizeFolderDrop(entries);
  return count > FOLDER_DROP_CONFIRM_FILES || (bytes > FOLDER_DROP_CONFIRM_BYTES && (hasFolder || count > 1));
}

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
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9]|conin\$|conout\$)(?:\.|$)/i.test(name)) name = `_${name}`;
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

/** Where a document made from the canvas goes: named by the last part of what was typed, or the default name. */
export function newDocumentPath(typed: string, first: boolean): string {
  const leaf = pathName(typed.trim().replaceAll("\\", "/")).replace(/\.markdown$/i, "");
  return `docs/${canvasDownloadName(leaf, first ? "design.md" : "untitled.md")}`;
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

/** An edge's hover presence: `hovered` lights its wire, `ready` also reveals the disconnect action. */
export type EdgeHoverState = "idle" | "hovered" | "ready";

const EDGE_HOVER_READY_MS = 120;
const EDGE_HOVER_LEAVE_MS = 250;

/**
 * Per-board edge hover state with subscriptions keyed by edge id. A change notifies only the
 * affected old and new edges, so a `useSyncExternalStore` subscriber reads a stable primitive
 * status and hovering one wire never re-renders the board or unrelated edges.
 */
export class EdgeHoverStore {
  private hovered: { id: string; ready: boolean } | undefined;
  private leaving = false;
  private readyTimer: ReturnType<typeof setTimeout> | undefined;
  private leaveTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly listeners = new Map<string, Set<() => void>>();

  /** The primitive status for one edge, usable directly as a `useSyncExternalStore` snapshot. */
  stateOf(id: string): EdgeHoverState {
    if (this.hovered?.id !== id) return "idle";
    return this.hovered.ready ? "ready" : "hovered";
  }

  /** Subscribes to status changes for one edge; returns its unsubscribe function. */
  subscribe(id: string, listener: () => void): () => void {
    let listeners = this.listeners.get(id);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(id, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && this.listeners.get(id) === listeners) this.listeners.delete(id);
    };
  }

  /** Pointer enters (or focus / edge actions re-assert) `id`: hovered now, ready after 120ms unless `immediate`. */
  enter(id: string, immediate = false): void {
    this.clearTimers();
    this.leaving = false;
    if (this.hovered?.id === id && this.hovered.ready) return;
    this.setHover({ id, ready: immediate });
    if (!immediate) {
      this.readyTimer = setTimeout(() => {
        this.readyTimer = undefined;
        if (this.hovered?.id === id && !this.hovered.ready) this.setHover({ id, ready: true });
      }, EDGE_HOVER_READY_MS);
    }
  }

  /** Pointer moved over an edge: recovers from a pending leave or a missed enter. */
  move(id: string): void {
    if (this.leaving || this.hovered?.id !== id) this.enter(id);
  }

  /** Pointer left an edge: keeps hover and its actions under the pointer for 250ms before clearing. */
  leave(): void {
    this.clearTimers();
    this.leaving = true;
    this.leaveTimer = setTimeout(() => {
      this.leaveTimer = undefined;
      this.leaving = false;
      this.setHover(undefined);
    }, EDGE_HOVER_LEAVE_MS);
  }

  /** Clears hover and pending timers immediately (board changed), notifying the affected edge. */
  clear(): void {
    this.clearTimers();
    this.leaving = false;
    this.setHover(undefined);
  }

  /** Cancels pending timers and resets state without notifying, for unmount and StrictMode cleanup. */
  dispose(): void {
    this.clearTimers();
    this.leaving = false;
    this.hovered = undefined;
  }

  private clearTimers(): void {
    clearTimeout(this.readyTimer);
    clearTimeout(this.leaveTimer);
    this.readyTimer = undefined;
    this.leaveTimer = undefined;
  }

  private setHover(next: { id: string; ready: boolean } | undefined): void {
    const previous = this.hovered;
    if (previous?.id === next?.id && previous?.ready === next?.ready) return;
    this.hovered = next;
    const changed = new Set<string>();
    if (previous) changed.add(previous.id);
    if (next) changed.add(next.id);
    for (const id of changed) {
      const listeners = this.listeners.get(id);
      if (!listeners) continue;
      for (const listener of Array.from(listeners)) listener();
    }
  }
}
