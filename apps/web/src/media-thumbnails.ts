// Bounded image and video WebP thumbnails with shared IntersectionObserver tracking,
// concurrency caps, persistent CacheStorage, and a ref-counted in-memory Object URL LRU.
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { PIXEL_ART } from "./ui/index.ts";

const THUMB_MAX = 320;
const SMALL_IMAGE_BYTES = 32 * 1024;
const IMAGE_CONCURRENCY = 4;
const VIDEO_CONCURRENCY = 1;
const VIDEO_TIMEOUT_MS = 6_000;
const VIDEO_SEEK_TIMEOUT_MS = 1_200;
const VIDEO_NUDGE_TIMEOUT_MS = 800;
const THUMB_CACHE = "omg-thumbnails-v2";
const LEGACY_THUMB_CACHE = "omg-thumbnails-v1";
const DURATION_HEADER = "x-omg-duration";
const MAX_CACHE_ENTRIES = 1_200;
const PRUNE_EVERY = 25;
const MAX_MEM_ENTRIES = 320;
const MAX_MEM_BYTES = 24 * 1024 * 1024;
const MAX_BYPASS_ENTRIES = 512;
const FRAME_GRID = 16;
const UNIFORM_SPREAD = 12;

export interface Semaphore {
  run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T>;
}

/** Async concurrency limiter whose queued waiters cancel immediately when `signal` aborts. */
export function createSemaphore(limit: number): Semaphore {
  let active = 0;
  const waiters: (() => void)[] = [];

  const release = () => {
    const next = waiters.shift();
    if (next) {
      next();
      return;
    }
    active -= 1;
  };

  return {
    async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      if (active < limit) {
        active += 1;
      } else {
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => {
            const index = waiters.indexOf(wake);
            if (index >= 0) waiters.splice(index, 1);
            reject(new DOMException("Aborted", "AbortError"));
          };
          const wake = () => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          };
          signal?.addEventListener("abort", onAbort, { once: true });
          waiters.push(wake);
        });
      }
      if (signal?.aborted) {
        release();
        throw new DOMException("Aborted", "AbortError");
      }
      try {
        return await task();
      } finally {
        release();
      }
    },
  };
}

const imageSemaphore = createSemaphore(IMAGE_CONCURRENCY);
const videoSemaphore = createSemaphore(VIDEO_CONCURRENCY);

// --- Foreground video playback priority & explicit decoder teardown ---

let foregroundVideos = 0;
const foregroundWaiters = new Set<() => void>();

/** Defers uncached background video poster extraction while a foreground `<video>` is active. */
export function beginForegroundVideo(): () => void {
  foregroundVideos += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    foregroundVideos = Math.max(0, foregroundVideos - 1);
    if (foregroundVideos === 0) {
      const wake = Array.from(foregroundWaiters);
      foregroundWaiters.clear();
      for (const resolve of wake) resolve();
    }
  };
}

/** Resolves once no foreground video player is active, aborting immediately when `signal` cancels. */
export function waitForegroundVideoIdle(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  if (foregroundVideos === 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      foregroundWaiters.delete(onIdle);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const onIdle = () => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    foregroundWaiters.add(onIdle);
  });
}

/** React hook that holds foreground video priority while `active` is true. */
export function useForegroundVideo(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    return beginForegroundVideo();
  }, [active]);
}

/** Pauses a `<video>` element and drops its `src` so WebKit/Chromium release hardware decoders and HTTP streams at once. */
export function releaseVideo(video: HTMLVideoElement | null): void {
  if (!video) return;
  video.pause();
  if (video.hasAttribute("src") || video.currentSrc) {
    video.removeAttribute("src");
    video.load();
  }
}

/**
 * Explicitly tears down a mounted `<video>` decoder on URL change or unmount while restoring `src` across
 * React StrictMode development remounts.
 */
export function useVideoLifecycle(ref: RefObject<HTMLVideoElement | null>, url: string | undefined): void {
  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    if (url && video.getAttribute("src") !== url) {
      video.setAttribute("src", url);
    }
    return () => {
      releaseVideo(video);
    };
  }, [ref, url]);
}

// --- Shared IntersectionObserver pool (one observer per (root, rootMargin)) ---

interface ElementCallbacks {
  callbacks: Set<(intersecting: boolean) => void>;
  last?: boolean;
}

interface ObserverEntry {
  observer: IntersectionObserver;
  callbacks: Map<Element, ElementCallbacks>;
}

const viewportObservers = new Map<string, ObserverEntry>();
const rootObservers = new WeakMap<Element, Map<string, ObserverEntry>>();

function observerPoolFor(root: Element | null): Map<string, ObserverEntry> {
  if (!root) return viewportObservers;
  let pool = rootObservers.get(root);
  if (!pool) {
    pool = new Map();
    rootObservers.set(root, pool);
  }
  return pool;
}

function observeViewport(
  element: Element,
  root: Element | null,
  rootMargin: string,
  callback: (intersecting: boolean) => void,
): () => void {
  if (typeof IntersectionObserver === "undefined") {
    callback(true);
    return () => {};
  }
  const pool = observerPoolFor(root);
  let entry = pool.get(rootMargin);
  if (!entry) {
    const callbacks = new Map<Element, ElementCallbacks>();
    const observer = new IntersectionObserver(
      (records) => {
        for (const record of records) {
          const rec = callbacks.get(record.target);
          if (!rec) continue;
          rec.last = record.isIntersecting;
          for (const listener of Array.from(rec.callbacks)) {
            if (rec.callbacks.has(listener)) listener(record.isIntersecting);
          }
        }
      },
      { root, rootMargin },
    );
    entry = { observer, callbacks };
    pool.set(rootMargin, entry);
  }
  let rec = entry.callbacks.get(element);
  if (!rec) {
    rec = { callbacks: new Set() };
    entry.callbacks.set(element, rec);
    entry.observer.observe(element);
  }
  rec.callbacks.add(callback);
  let active = true;
  const stop = () => {
    if (!active) return;
    active = false;
    const current = pool.get(rootMargin);
    if (!current) return;
    const currentRec = current.callbacks.get(element);
    if (!currentRec) return;
    currentRec.callbacks.delete(callback);
    if (currentRec.callbacks.size === 0) {
      current.observer.unobserve(element);
      current.callbacks.delete(element);
    }
    if (current.callbacks.size === 0) {
      current.observer.disconnect();
      pool.delete(rootMargin);
    }
  };
  if (rec.last !== undefined) callback(rec.last);
  return stop;
}

/**
 * Tracks whether `ref` is within `rootMargin` of the viewport (or optional `root` scroll container) using a shared
 * IntersectionObserver. With `trackExit: true`, flips back to `false` when scrolled away so offscreen tiles can free
 * bitmaps/decoders.
 */
export function useNearViewport(
  ref: RefObject<Element | null>,
  options?: { root?: RefObject<Element | null>; rootMargin?: string; trackExit?: boolean; enabled?: boolean },
): boolean {
  const rootRef = options?.root;
  const rootMargin = options?.rootMargin ?? "160px";
  const trackExit = options?.trackExit ?? false;
  const enabled = options?.enabled ?? true;
  const [near, setNear] = useState(() => enabled && typeof IntersectionObserver === "undefined");

  useEffect(() => {
    if (!enabled) {
      setNear(false);
      return;
    }
    const element = ref.current;
    if (!element) return;
    if (typeof IntersectionObserver === "undefined") {
      setNear(true);
      return;
    }
    const rootElement = rootRef?.current ?? null;
    let stopped = false;
    let stop: (() => void) | undefined;
    stop = observeViewport(element, rootElement, rootMargin, (intersecting) => {
      if (stopped) return;
      if (trackExit) {
        setNear(intersecting);
      } else if (intersecting) {
        stopped = true;
        stop?.();
        setNear(true);
      }
    });
    if (stopped) {
      stop();
      return;
    }
    return () => {
      stopped = true;
      stop();
    };
  }, [ref, rootRef, rootMargin, trackExit, enabled]);

  return enabled && near;
}

// --- Persistent CacheStorage helpers (shared with 3D stills) ---

const cacheWrites = new Map<string, number>();
let legacyCachePruned = false;

function pruneLegacyThumbCache(): void {
  if (legacyCachePruned || typeof caches === "undefined") return;
  legacyCachePruned = true;
  void caches.delete(LEGACY_THUMB_CACHE).catch(() => {});
}

function parseDurationHeader(value: string | null): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

async function matchCachedResponse(cacheName: string, key: string): Promise<Response | undefined> {
  if (typeof caches === "undefined") return undefined;
  try {
    const cache = await caches.open(cacheName);
    return (await cache.match(key)) ?? undefined;
  } catch {
    return undefined;
  }
}

/** Reads a cached Blob by request key from `CacheStorage`, returning undefined when unavailable or absent. */
export async function readCachedBlob(cacheName: string, key: string): Promise<Blob | undefined> {
  const match = await matchCachedResponse(cacheName, key);
  return match ? match.blob().catch(() => undefined) : undefined;
}

async function readCachedThumb(key: string): Promise<{ blob: Blob; duration?: number } | undefined> {
  pruneLegacyThumbCache();
  const match = await matchCachedResponse(THUMB_CACHE, key);
  if (!match) return undefined;
  const blob = await match.blob().catch(() => undefined);
  return blob ? { blob, duration: parseDurationHeader(match.headers.get(DURATION_HEADER)) } : undefined;
}

/** Writes `blob` to `CacheStorage` under `key` and periodically prunes oldest entries past `maxEntries`. */
export async function writeCachedBlob(cacheName: string, key: string, blob: Blob, maxEntries: number, extraHeaders?: Record<string, string>): Promise<void> {
  if (typeof caches === "undefined") return;
  try {
    const cache = await caches.open(cacheName);
    await cache.put(
      key,
      new Response(blob, {
        headers: {
          "content-type": blob.type || "image/webp",
          "cache-control": "private, max-age=31536000, immutable",
          ...extraHeaders,
        },
      }),
    );
    const count = (cacheWrites.get(cacheName) ?? 0) + 1;
    cacheWrites.set(cacheName, count);
    if (count % PRUNE_EVERY === 0) {
      const keys = await cache.keys();
      if (keys.length > maxEntries) {
        const drop = keys.length - Math.floor(maxEntries * 0.85);
        await Promise.all(keys.slice(0, drop).map((request) => cache.delete(request)));
      }
    }
  } catch {
    // Quota exceeded or restricted storage context: in-memory cache still works.
  }
}

async function writeCachedThumb(key: string, blob: Blob, duration?: number): Promise<void> {
  pruneLegacyThumbCache();
  const extra = duration !== undefined && Number.isFinite(duration) && duration > 0 ? { [DURATION_HEADER]: String(Math.round(duration * 100) / 100) } : undefined;
  await writeCachedBlob(THUMB_CACHE, key, blob, MAX_CACHE_ENTRIES, extra);
}

// --- Bounded ref-counted in-memory Object URL LRU ---

interface MemEntry {
  objectUrl: string;
  bytes: number;
  refs: number;
  duration?: number;
}

const memCache = new Map<string, MemEntry>();
let memBytes = 0;

function evictMem(): void {
  if (memCache.size <= MAX_MEM_ENTRIES && memBytes <= MAX_MEM_BYTES) return;
  for (const [key, entry] of memCache) {
    if (memCache.size <= MAX_MEM_ENTRIES && memBytes <= MAX_MEM_BYTES) break;
    if (entry.refs > 0) continue;
    URL.revokeObjectURL(entry.objectUrl);
    memBytes -= entry.bytes;
    memCache.delete(key);
  }
}

export function acquireExistingMem(key: string): { objectUrl: string; duration?: number } | undefined {
  const entry = memCache.get(key);
  if (!entry) return undefined;
  // Touch to MRU position.
  memCache.delete(key);
  memCache.set(key, entry);
  entry.refs += 1;
  return { objectUrl: entry.objectUrl, duration: entry.duration };
}

export function acquireMem(key: string, blob: Blob, duration?: number): { objectUrl: string; duration?: number } {
  const existing = acquireExistingMem(key);
  if (existing) return existing;
  const objectUrl = URL.createObjectURL(blob);
  const bytes = blob.size;
  memCache.set(key, { objectUrl, bytes, refs: 1, duration });
  memBytes += bytes;
  evictMem();
  return { objectUrl, duration };
}

export function releaseMem(key: string): void {
  const entry = memCache.get(key);
  if (!entry) return;
  entry.refs = Math.max(0, entry.refs - 1);
  evictMem();
}

export interface HeldMemKey {
  readonly current: string | undefined;
  hold(nextKey: string): void;
  release(): void;
}

/** Holds at most one ref-counted Object URL key per component instance, releasing it on swap or unmount (StrictMode-safe). */
export function useHeldMemKey(): HeldMemKey {
  const keyRef = useRef<string | undefined>(undefined);
  const handleRef = useRef<HeldMemKey | undefined>(undefined);
  if (!handleRef.current) {
    const release = () => {
      const held = keyRef.current;
      if (!held) return;
      keyRef.current = undefined;
      releaseMem(held);
    };
    handleRef.current = {
      get current() {
        return keyRef.current;
      },
      hold(nextKey: string) {
        const prevKey = keyRef.current;
        keyRef.current = nextKey;
        if (prevKey) releaseMem(prevKey);
      },
      release,
    };
  }
  const handle = handleRef.current;
  // Layout phase matches acquisition effects so StrictMode double-mount/unmount stays balanced.
  useLayoutEffect(() => handle.release, [handle]);
  return handle;
}

// --- Image header inspection & canvas encoding ---

const bypassedUrls = new Set<string>();

function rememberBypass(url: string): void {
  bypassedUrls.delete(url);
  bypassedUrls.add(url);
  if (bypassedUrls.size > MAX_BYPASS_ENTRIES) {
    const oldest = bypassedUrls.values().next().value;
    if (oldest !== undefined) bypassedUrls.delete(oldest);
  }
}

function urlInfo(url: string): { path: string; versioned: boolean; absolute: string } {
  const parsed = new URL(url, typeof location === "undefined" ? "http://engine" : location.href);
  const path = parsed.searchParams.get("path") ?? parsed.pathname;
  const versioned = parsed.searchParams.has("v") || parsed.searchParams.has("checkpoint");
  return { path, versioned, absolute: parsed.toString() };
}

function isBypassExtension(filePath: string): boolean {
  return /\.(?:gif|svg)$/i.test(filePath);
}

export function thumbCacheKey(absolute: string, maxDim: number): string {
  if (maxDim === THUMB_MAX) return absolute;
  const parsed = new URL(absolute);
  parsed.searchParams.set("__omg_thumb", String(maxDim));
  return parsed.toString();
}

export interface ImageHeader {
  width?: number;
  height?: number;
  animated?: boolean;
  hasAlpha?: boolean;
}

/** Reads dimensions, animation, and alpha flags from PNG/WebP/JPEG headers without decoding full pixel buffers. */
export async function inspectImageHeader(blob: Blob): Promise<ImageHeader> {
  const head = new Uint8Array(await blob.slice(0, 65_536).arrayBuffer());
  if (head.length < 12) return {};
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);

  // PNG: 8-byte signature + IHDR + chunks up to IDAT (acTL marks APNG; tRNS adds transparency to RGB/grayscale/palette).
  if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 && head.length >= 26) {
    const width = view.getUint32(16);
    const height = view.getUint32(20);
    const colorType = head[25]!;
    let animated = false;
    let sawTrns = false;
    let sawIdat = false;
    let offset = 8;
    while (offset + 8 <= head.length) {
      const length = view.getUint32(offset);
      const type = view.getUint32(offset + 4);
      if (type === 0x6163544c) {
        // acTL
        animated = true;
        break;
      }
      if (type === 0x74524e53) {
        // tRNS
        sawTrns = true;
      }
      if (type === 0x49444154) {
        // IDAT
        sawIdat = true;
        break;
      }
      if (length > head.length || offset + 12 + length > head.length) break;
      offset += 12 + length;
    }
    // Only assert opacity once IDAT is reached without encountering tRNS; large pre-IDAT metadata leaves alpha unknown (safe default: true).
    const hasAlpha = colorType === 4 || colorType === 6 || sawTrns ? true : sawIdat ? false : undefined;
    return { width, height, animated, ...(hasAlpha !== undefined ? { hasAlpha } : {}) };
  }

  // WebP: RIFF....WEBP
  if (head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46 && head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50 && head.length >= 30) {
    const chunk = view.getUint32(12);
    if (chunk === 0x56503858) {
      // VP8X: bit 1 indicates animation; bit 4 indicates alpha.
      const animated = (head[20]! & 0x02) !== 0;
      const hasAlpha = (head[20]! & 0x10) !== 0;
      const width = 1 + (head[24]! | (head[25]! << 8) | (head[26]! << 16));
      const height = 1 + (head[27]! | (head[28]! << 8) | (head[29]! << 16));
      return { width, height, animated, hasAlpha };
    }
    if (chunk === 0x56503820 && head[23] === 0x9d && head[24] === 0x01 && head[25] === 0x2a) {
      return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff, hasAlpha: false };
    }
    if (chunk === 0x5650384c && head[20] === 0x2f) {
      const bits = view.getUint32(21, true);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1, hasAlpha: (bits & 0x1000_0000) !== 0 };
    }
  }

  // JPEG: FF D8 ... SOF0/SOF1/SOF2 (never carries an alpha channel).
  if (head[0] === 0xff && head[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 <= head.length) {
      if (head[offset] !== 0xff) break;
      const marker = head[offset + 1]!;
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        offset += 2;
        continue;
      }
      const segmentLength = view.getUint16(offset + 2);
      if (segmentLength < 2) break;
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        return { height: view.getUint16(offset + 5), width: view.getUint16(offset + 7), hasAlpha: false };
      }
      offset += 2 + segmentLength;
    }
    return { hasAlpha: false };
  }

  return {};
}

/** Returns aspect-preserving `createImageBitmap` resize options when an image exceeds `maxDim`, else undefined. */
export function imageBitmapResizeOptions(
  header: Pick<ImageHeader, "width" | "height">,
  maxDim: number,
): ImageBitmapOptions | undefined {
  if (!header.width || !header.height || Math.max(header.width, header.height) <= maxDim) return undefined;
  return header.width >= header.height
    ? { resizeWidth: maxDim, resizeQuality: "medium" }
    : { resizeHeight: maxDim, resizeQuality: "medium" };
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));
}

async function encodeOffscreenBlob(canvas: OffscreenCanvas, hasAlpha: boolean, quality = 0.8): Promise<Blob> {
  if (supportsWebpEncode !== false) {
    try {
      const webp = await canvas.convertToBlob({ type: "image/webp", quality });
      if (webp.type === "image/webp") {
        supportsWebpEncode = true;
        return webp;
      }
      supportsWebpEncode = false;
    } catch {
      supportsWebpEncode = false;
    }
  }
  if (!hasAlpha) {
    try {
      const jpeg = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.82 });
      if (jpeg.type === "image/jpeg") return jpeg;
    } catch {
      // Fall through to PNG below.
    }
  }
  return await canvas.convertToBlob({ type: "image/png" });
}

async function encodeDrawable(source: CanvasImageSource, width: number, height: number, hasAlpha = true, quality = 0.8): Promise<Blob> {
  if (typeof OffscreenCanvas !== "undefined" && typeof OffscreenCanvas.prototype.convertToBlob === "function") {
    const canvas = new OffscreenCanvas(width, height);
    try {
      const context = canvas.getContext("2d");
      if (context) {
        context.drawImage(source, 0, 0, width, height);
        return await encodeOffscreenBlob(canvas, hasAlpha, quality);
      }
    } catch {
      // Fall back to HTMLCanvasElement if OffscreenCanvas drawing or encoding is partially unsupported.
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  try {
    const context = canvas.getContext("2d");
    if (!context) throw new Error("2D canvas unavailable");
    context.drawImage(source, 0, 0, width, height);
    return await encodeCanvasBlob(canvas, hasAlpha, quality);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

class MissingMediaError extends Error {
  constructor() {
    super("Media file not found");
    this.name = "MissingMediaError";
  }
}

export type FrameQuality = "transparent" | "uniform" | "content";

/**
 * Classifies RGBA pixels captured from a video frame so uncomposited transparent frames are never
 * cached as blank thumbnails, and flat fade-in/loading frames can trigger a later timestamp sample.
 */
export function classifyFramePixels(
  data: Uint8ClampedArray,
  width: number,
  height: number,
): { kind: FrameQuality; hasAlpha: boolean } {
  if (width <= 0 || height <= 0 || data.length < width * height * 4) {
    return { kind: "transparent", hasAlpha: false };
  }
  const cols = Math.min(FRAME_GRID, width);
  const rows = Math.min(FRAME_GRID, height);
  let maxAlpha = 0;
  let minAlpha = 255;
  let minR = 255;
  let maxR = 0;
  let minG = 255;
  let maxG = 0;
  let minB = 255;
  let maxB = 0;

  for (let row = 0; row < rows; row++) {
    const y = rows === 1 ? Math.floor(height / 2) : Math.min(height - 1, Math.floor(((row + 0.5) / rows) * height * 0.9 + height * 0.05));
    for (let col = 0; col < cols; col++) {
      const x = cols === 1 ? Math.floor(width / 2) : Math.min(width - 1, Math.floor(((col + 0.5) / cols) * width * 0.9 + width * 0.05));
      const offset = (y * width + x) * 4;
      const a = data[offset + 3]!;
      if (a > maxAlpha) maxAlpha = a;
      if (a < minAlpha) minAlpha = a;
      if (a > 0) {
        const r = data[offset]!;
        const g = data[offset + 1]!;
        const b = data[offset + 2]!;
        if (r < minR) minR = r;
        if (r > maxR) maxR = r;
        if (g < minG) minG = g;
        if (g > maxG) maxG = g;
        if (b < minB) minB = b;
        if (b > maxB) maxB = b;
      }
    }
  }

  if (maxAlpha === 0) {
    // Full-alpha fallback ensures a small centered sprite on a transparent video isn't dismissed.
    for (let i = 3; i < data.length; i += 4) {
      if (data[i]! > 0) return { kind: "content", hasAlpha: true };
    }
    return { kind: "transparent", hasAlpha: false };
  }

  const hasAlpha = minAlpha < 250;
  if (hasAlpha && maxAlpha > 20) return { kind: "content", hasAlpha: true };
  const uniform = maxR - minR <= UNIFORM_SPREAD && maxG - minG <= UNIFORM_SPREAD && maxB - minB <= UNIFORM_SPREAD;
  return { kind: uniform ? "uniform" : "content", hasAlpha };
}

/** Candidate seek timestamps (in seconds) for capturing a representative non-blank video poster frame. */
export function videoPosterTimestamps(duration: number): number[] {
  if (!Number.isFinite(duration) || duration <= 0) return [0];
  if (duration <= 0.4) return [Math.min(0.1, duration / 4)];
  const first = Math.min(0.5, duration * 0.15);
  const second = Math.min(1.5, duration * 0.35);
  return second - first >= 0.15 ? [first, second] : [first];
}

let supportsWebpEncode: boolean | undefined;

/** Encodes a canvas as WebP where supported, falling back to JPEG (opaque) or PNG (alpha) on WebKit. */
export async function encodeCanvasBlob(canvas: HTMLCanvasElement, hasAlpha: boolean, quality = 0.8): Promise<Blob> {
  if (supportsWebpEncode !== false) {
    const webp = await canvasToBlob(canvas, "image/webp", quality);
    if (webp && webp.type === "image/webp") {
      supportsWebpEncode = true;
      return webp;
    }
    supportsWebpEncode = false;
  }
  if (!hasAlpha) {
    const jpeg = await canvasToBlob(canvas, "image/jpeg", 0.82);
    if (jpeg) return jpeg;
  }
  const png = await canvasToBlob(canvas, "image/png");
  if (png) return png;
  throw new Error("Thumbnail encoding failed");
}

function createFrameSampler(width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) {
    canvas.width = 0;
    canvas.height = 0;
    throw new Error("2D canvas unavailable");
  }
  return {
    sample(source: CanvasImageSource) {
      context.clearRect(0, 0, width, height);
      context.drawImage(source, 0, 0, width, height);
      return classifyFramePixels(context.getImageData(0, 0, width, height).data, width, height);
    },
    encode: (hasAlpha: boolean) => encodeCanvasBlob(canvas, hasAlpha),
    dispose() {
      canvas.width = 0;
      canvas.height = 0;
    },
  };
}

function fitBounds(width: number, height: number, max: number): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= max) return { width, height };
  const scale = max / longest;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

type ThumbResult = { kind: "blob"; blob: Blob; duration?: number } | { kind: "passthrough" };

async function generateImageThumb(url: string, cacheKey: string, versioned: boolean, maxDim: number, signal: AbortSignal): Promise<ThumbResult> {
  if (versioned) {
    const cached = await readCachedThumb(cacheKey);
    if (cached) return { kind: "blob", blob: cached.blob };
  }
  return imageSemaphore.run(async () => {
    const response = await fetch(url, { signal });
    if (response.status === 404 || response.status === 410) throw new MissingMediaError();
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const blob = await response.blob();
    if (blob.type === "image/gif" || blob.type === "image/svg+xml") {
      rememberBypass(url);
      return { kind: "passthrough" };
    }
    const header = await inspectImageHeader(blob);
    const knownLongest = header.width && header.height ? Math.max(header.width, header.height) : undefined;
    if (header.animated || (knownLongest !== undefined && knownLongest <= PIXEL_ART)) {
      rememberBypass(url);
      return { kind: "passthrough" };
    }
    if (blob.size <= SMALL_IMAGE_BYTES && (knownLongest === undefined || knownLongest <= maxDim)) {
      return { kind: "passthrough" };
    }
    if (typeof createImageBitmap !== "function") {
      rememberBypass(url);
      return { kind: "passthrough" };
    }
    const resizeOptions = imageBitmapResizeOptions(header, maxDim);
    const bitmap = resizeOptions ? await createImageBitmap(blob, resizeOptions) : await createImageBitmap(blob);
    try {
      if (!resizeOptions && Math.max(bitmap.width, bitmap.height) <= PIXEL_ART) {
        rememberBypass(url);
        return { kind: "passthrough" };
      }
      const target = fitBounds(bitmap.width, bitmap.height, maxDim);
      const downscaled =
        Boolean(resizeOptions) ||
        target.width < bitmap.width ||
        target.height < bitmap.height ||
        (knownLongest !== undefined && knownLongest > maxDim);
      const encoded = await encodeDrawable(bitmap, target.width, target.height, header.hasAlpha ?? true);
      // Always keep the downscaled thumbnail when pixel dimensions were reduced so high-compression 4K PNGs cannot blow decoded RGBA budgets.
      const result = downscaled || encoded.size < blob.size ? encoded : blob;
      if (versioned) void writeCachedThumb(cacheKey, result);
      return { kind: "blob", blob: result };
    } finally {
      bitmap.close();
    }
  }, signal);
}

async function isMissingUrl(url: string, signal: AbortSignal): Promise<boolean> {
  try {
    const response = await fetch(url, { method: "HEAD", signal });
    return response.status === 404 || response.status === 410;
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === "AbortError") throw cause;
    return false;
  }
}

function waitVideoEvent(
  video: HTMLVideoElement,
  readyCheck: (event?: Event) => boolean,
  events: readonly string[],
  timeoutMs: number,
  signal: AbortSignal,
  onStart?: () => void,
): Promise<boolean> {
  if (signal.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  if (!onStart && readyCheck()) return Promise.resolve(true);
  return new Promise<boolean>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      video.removeEventListener("error", onError);
      for (const name of events) video.removeEventListener(name, onReady);
    };
    const finish = (ok: boolean, error?: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(ok);
    };
    const onAbort = () => finish(false, new DOMException("Aborted", "AbortError"));
    const onError = () => finish(false, new Error("Video failed to decode"));
    const onReady = (event: Event) => {
      if (readyCheck(event)) finish(true);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    video.addEventListener("error", onError, { once: true });
    for (const name of events) video.addEventListener(name, onReady);
    const timer = setTimeout(() => finish(readyCheck()), timeoutMs);
    if (onStart) {
      try {
        onStart();
      } catch {
        finish(false);
      }
    }
  });
}

function seekVideoTo(video: HTMLVideoElement, target: number, signal: AbortSignal): Promise<boolean> {
  if (target <= 0 || Math.abs(video.currentTime - target) < 0.01) {
    return waitVideoEvent(video, () => video.readyState >= 2, ["loadeddata", "canplay"], VIDEO_SEEK_TIMEOUT_MS, signal);
  }
  let seeked = false;
  return waitVideoEvent(
    video,
    (event) => {
      if (event?.type === "seeked") seeked = true;
      return seeked && video.readyState >= 2;
    },
    ["seeked", "loadeddata", "canplay"],
    VIDEO_SEEK_TIMEOUT_MS,
    signal,
    () => {
      video.currentTime = target;
    },
  );
}

/**
 * Forces WebKit to upload a video frame into the 2D canvas compositor when a detached paused
 * `<video>` renders an all-transparent bitmap on `drawImage`.
 */
async function nudgeVideoFrame(video: HTMLVideoElement, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  if (!video.isConnected && typeof document !== "undefined" && document.body) {
    video.setAttribute("aria-hidden", "true");
    video.style.cssText = "position:fixed;left:-9999px;top:-9999px;width:2px;height:2px;opacity:0.001;pointer-events:none;";
    document.body.appendChild(video);
  }
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let rvfcId: number | undefined;
    let rafId: number | undefined;
    const withRvfc = video as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number;
      cancelVideoFrameCallback?: (id: number) => void;
    };
    const cleanup = () => {
      clearTimeout(timer);
      if (rafId !== undefined) cancelAnimationFrame(rafId);
      signal.removeEventListener("abort", onAbort);
      video.removeEventListener("timeupdate", onDone);
      if (rvfcId !== undefined && typeof withRvfc.cancelVideoFrameCallback === "function") {
        try {
          withRvfc.cancelVideoFrameCallback(rvfcId);
        } catch {
          // Ignore teardown errors on cancelled callback handles.
        }
      }
      video.pause();
    };
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const onAbort = () => finish(new DOMException("Aborted", "AbortError"));
    const onDone = () => finish();
    signal.addEventListener("abort", onAbort, { once: true });
    video.addEventListener("timeupdate", onDone, { once: true });
    if (typeof withRvfc.requestVideoFrameCallback === "function") {
      rvfcId = withRvfc.requestVideoFrameCallback(onDone);
    }
    const timer = setTimeout(onDone, VIDEO_NUDGE_TIMEOUT_MS);
    void video.play().catch(() => {
      // Autoplay denied: still give the attached element two paint ticks to commit the seeked frame.
      rafId = requestAnimationFrame(() => {
        rafId = requestAnimationFrame(onDone);
      });
    });
  });
}

async function captureViaVideoElement(url: string, signal: AbortSignal): Promise<{ blob: Blob; duration?: number }> {
  const video = document.createElement("video");
  video.muted = true;
  video.defaultMuted = true;
  video.volume = 0;
  video.playsInline = true;
  video.preload = "auto";
  let sampler: ReturnType<typeof createFrameSampler> | undefined;
  let nudged = false;
  try {
    video.src = url;
    video.load();
    const hasMeta = await waitVideoEvent(
      video,
      () => video.readyState >= 1 && video.videoWidth > 0 && video.videoHeight > 0,
      ["loadedmetadata", "loadeddata", "canplay"],
      VIDEO_TIMEOUT_MS,
      signal,
    );
    if (!hasMeta || video.videoWidth <= 0 || video.videoHeight <= 0) {
      throw new Error("Video thumbnail timed out");
    }

    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : undefined;
    const target = fitBounds(video.videoWidth, video.videoHeight, THUMB_MAX);
    sampler = createFrameSampler(target.width, target.height);

    let uniformFallback: Blob | undefined;
    for (const timestamp of videoPosterTimestamps(duration ?? 0)) {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      const soughtOk = await seekVideoTo(video, timestamp, signal);
      if (video.readyState < 2 && !nudged) {
        nudged = true;
        await nudgeVideoFrame(video, signal);
      }
      if (video.readyState < 2) continue;

      let inspection = sampler.sample(video);
      if (inspection.kind === "transparent" && !nudged) {
        nudged = true;
        await nudgeVideoFrame(video, signal);
        if (video.readyState >= 2) inspection = sampler.sample(video);
      }

      if (inspection.kind === "content") {
        return { blob: await sampler.encode(inspection.hasAlpha), duration };
      }
      if (inspection.kind === "uniform" && !uniformFallback) {
        uniformFallback = await sampler.encode(inspection.hasAlpha);
      }
      // Unseekable streams (e.g. MediaRecorder WebM without Cues) won't benefit from additional seeks.
      if (!soughtOk && timestamp > 0) break;
    }

    if (uniformFallback) return { blob: uniformFallback, duration };
    throw new Error("Video rendered a blank frame");
  } finally {
    releaseVideo(video);
    if (video.parentNode) video.parentNode.removeChild(video);
    sampler?.dispose();
  }
}

/** Secondary WebCodecs poster extractor via lazy-loaded `mediabunny` when `<video>` cannot decode or composite a frame. */
async function captureViaMediabunny(url: string, signal: AbortSignal): Promise<{ blob: Blob; duration?: number }> {
  if (typeof VideoDecoder === "undefined") throw new Error("WebCodecs unavailable");
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  const { ALL_FORMATS, CanvasSink, Input, UrlSource } = await import("mediabunny");
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  const input = new Input({
    formats: ALL_FORMATS,
    source: new UrlSource(url, { getRetryDelay: () => null, parallelism: 1, maxCacheSize: 4 * 1024 * 1024 }),
  });
  const onAbort = () => input.dispose();
  signal.addEventListener("abort", onAbort, { once: true });
  const timeout = setTimeout(() => input.dispose(), VIDEO_TIMEOUT_MS);
  let sampler: ReturnType<typeof createFrameSampler> | undefined;
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track || !(await track.canDecode())) throw new Error("Video track not decodable");
    const start = await track.getFirstTimestamp();
    const rawDuration = (await track.computeDuration()) - start;
    const duration = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : undefined;
    const target = fitBounds(track.displayWidth || THUMB_MAX, track.displayHeight || THUMB_MAX, THUMB_MAX);
    sampler = createFrameSampler(target.width, target.height);
    const sink = new CanvasSink(track, { width: target.width, height: target.height, fit: "fill", poolSize: 1 });
    let uniformFallback: Blob | undefined;
    for (const ts of videoPosterTimestamps(duration ?? 0)) {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      const wrapped = await sink.getCanvas(start + ts);
      if (!wrapped) continue;
      const inspection = sampler.sample(wrapped.canvas);
      if (inspection.kind === "content") {
        return { blob: await sampler.encode(inspection.hasAlpha), duration };
      }
      if (inspection.kind === "uniform" && !uniformFallback) {
        uniformFallback = await sampler.encode(inspection.hasAlpha);
      }
    }
    if (uniformFallback) return { blob: uniformFallback, duration };
    throw new Error("Video rendered a blank frame");
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", onAbort);
    input.dispose();
    sampler?.dispose();
  }
}

/** Captures a single bounded poster frame (plus duration) and immediately tears down the `<video>` hardware decoder. */
async function generateVideoThumb(url: string, cacheKey: string, versioned: boolean, signal: AbortSignal): Promise<ThumbResult> {
  if (versioned) {
    const cached = await readCachedThumb(cacheKey);
    if (cached) return { kind: "blob", blob: cached.blob, duration: cached.duration };
  }
  await waitForegroundVideoIdle(signal);
  return videoSemaphore.run(async () => {
    await waitForegroundVideoIdle(signal);
    let captured: { blob: Blob; duration?: number };
    try {
      captured = await captureViaVideoElement(url, signal);
    } catch (cause) {
      if (signal.aborted || (cause instanceof DOMException && cause.name === "AbortError")) throw cause;
      if (await isMissingUrl(url, signal)) throw new MissingMediaError();
      captured = await captureViaMediabunny(url, signal);
    }
    if (versioned) void writeCachedThumb(cacheKey, captured.blob, captured.duration);
    return { kind: "blob", blob: captured.blob, duration: captured.duration };
  }, signal);
}

// --- In-flight deduplication with waiter ref-counting ---

interface InFlight {
  promise: Promise<ThumbResult>;
  controller: AbortController;
  waiters: number;
}

const inFlight = new Map<string, InFlight>();

function requestThumb(
  key: string,
  url: string,
  kind: "image" | "video",
  cacheKey: string,
  versioned: boolean,
  maxDim: number,
): { promise: Promise<ThumbResult>; cancel: () => void } {
  let entry = inFlight.get(key);
  if (!entry) {
    const controller = new AbortController();
    const promise = (
      kind === "image"
        ? generateImageThumb(url, cacheKey, versioned, maxDim, controller.signal)
        : generateVideoThumb(url, cacheKey, versioned, controller.signal)
    ).finally(() => {
      if (inFlight.get(key) === entry) inFlight.delete(key);
    });
    entry = { promise, controller, waiters: 0 };
    inFlight.set(key, entry);
  }
  entry.waiters += 1;
  let cancelled = false;
  const current = entry;
  return {
    promise: current.promise,
    cancel: () => {
      if (cancelled) return;
      cancelled = true;
      current.waiters -= 1;
      if (current.waiters === 0 && inFlight.get(key) === current) {
        current.controller.abort();
        inFlight.delete(key);
      }
    },
  };
}

export interface MediaThumbnailState {
  src: string | undefined;
  /** Whether the observed element is currently within `rootMargin` of the viewport/scroll container. */
  near: boolean;
  failed: boolean;
  missing: boolean;
  /** True when `src` is the original unscaled file URL (small/SVG/GIF/APNG/pixel-art bypass). */
  passthrough?: boolean;
  duration?: number;
}

export interface MediaThumbnailOptions {
  bytes?: number;
  /** Optional known pixel longest edge (from engine header probe) so small-byte high-res PNGs aren't bypassed past `maxDim`. */
  knownMaxDim?: number;
  /** Longest thumbnail edge in pixels (defaults to 320; larger sizes use distinct cache keys while falling back to warm 320px previews during loads). */
  maxDim?: number;
  /** Optional scroll container passed to `IntersectionObserver` for real lookahead inside nested scrollers. */
  root?: RefObject<Element | null>;
  rootMargin?: string;
  trackExit?: boolean;
  active?: boolean;
  /** When true, serves instant hits from memory/CacheStorage and retains already-displayed thumbnails, while deferring cold network fetch/decode. */
  deferCold?: boolean;
}

interface ThumbHookState {
  url: string;
  memKey?: string;
  src?: string;
  passthrough?: boolean;
  duration?: number;
  failed: boolean;
  missing: boolean;
}

/**
 * Loads a bounded WebP/JPEG thumbnail for `url` while `ref` is near the viewport, releasing its Object URL
 * reference when scrolled away. Small/pixel-art/GIF/APNG/SVG images pass through untouched.
 */
export function useMediaThumbnail(
  ref: RefObject<Element | null>,
  url: string | undefined,
  kind: "image" | "video",
  options?: MediaThumbnailOptions,
): MediaThumbnailState {
  const active = options?.active ?? true;
  const deferCold = options?.deferCold ?? false;
  const maxDim = kind === "image" ? (options?.maxDim ?? THUMB_MAX) : THUMB_MAX;
  const near = useNearViewport(ref, {
    root: options?.root,
    rootMargin: options?.rootMargin ?? "160px",
    trackExit: options?.trackExit ?? true,
    enabled: Boolean(url) && active,
  });
  const [state, setState] = useState<ThumbHookState>();
  const stateRef = useRef(state);
  stateRef.current = state;
  const held = useHeldMemKey();

  useLayoutEffect(() => {
    if (!url || !active || !near) {
      held.release();
      setState(undefined);
      return;
    }

    const info = urlInfo(url);
    const smallEnoughToBypass =
      options?.bytes !== undefined &&
      options.bytes <= SMALL_IMAGE_BYTES &&
      (options.knownMaxDim === undefined || options.knownMaxDim <= maxDim);
    if (kind === "image" && (isBypassExtension(info.path) || smallEnoughToBypass || bypassedUrls.has(url))) {
      held.release();
      setState({ url, src: url, passthrough: true, failed: false, missing: false });
      return;
    }

    const cacheKey = thumbCacheKey(info.absolute, maxDim);
    const memKey = `${kind}:${cacheKey}`;
    const baseMemKey = maxDim !== THUMB_MAX ? `${kind}:${info.absolute}` : undefined;

    if (held.current === memKey && stateRef.current?.url === url && stateRef.current.memKey === memKey) {
      return;
    }

    const swapHeld = (nextKey: string, objectUrl: string, duration?: number) => {
      held.hold(nextKey);
      setState({ url, memKey: nextKey, src: objectUrl, passthrough: false, duration, failed: false, missing: false });
    };

    const existing = acquireExistingMem(memKey);
    if (existing) {
      swapHeld(memKey, existing.objectUrl, existing.duration);
      return;
    }

    // Switching to a different URL must clear any prior file's thumbnail immediately; changing `maxDim` on the same URL keeps the current preview visible until the target size arrives.
    const sameUrlPreview = stateRef.current?.url === url && Boolean(stateRef.current.src);
    if (!sameUrlPreview) {
      held.release();
      if (baseMemKey) {
        const baseExisting = acquireExistingMem(baseMemKey);
        if (baseExisting) {
          swapHeld(baseMemKey, baseExisting.objectUrl, baseExisting.duration);
        } else {
          setState(undefined);
        }
      } else {
        setState(undefined);
      }
    }

    let cancelled = false;

    if (deferCold) {
      if (!info.versioned) return;
      void (async () => {
        const cached = await readCachedThumb(cacheKey);
        if (cancelled) return;
        if (cached) {
          const acquired = acquireMem(memKey, cached.blob, cached.duration);
          swapHeld(memKey, acquired.objectUrl, acquired.duration);
          return;
        }
        if (baseMemKey && held.current !== baseMemKey && (!stateRef.current || stateRef.current.url !== url || !stateRef.current.src)) {
          const baseCached = await readCachedThumb(info.absolute);
          if (cancelled || !baseCached) return;
          const acquired = acquireMem(baseMemKey, baseCached.blob, baseCached.duration);
          swapHeld(baseMemKey, acquired.objectUrl, acquired.duration);
        }
      })();
      return () => {
        cancelled = true;
      };
    }

    const { promise, cancel } = requestThumb(memKey, url, kind, cacheKey, info.versioned, maxDim);
    promise.then(
      (result) => {
        if (cancelled) return;
        if (result.kind === "passthrough") {
          held.release();
          setState({ url, src: url, passthrough: true, failed: false, missing: false });
          return;
        }
        const acquired = acquireMem(memKey, result.blob, result.duration);
        swapHeld(memKey, acquired.objectUrl, acquired.duration);
      },
      (cause: unknown) => {
        if (cancelled || (cause instanceof DOMException && cause.name === "AbortError")) return;
        if (stateRef.current?.url !== url || !stateRef.current.src) {
          held.release();
          setState({ url, src: undefined, failed: true, missing: cause instanceof MissingMediaError });
        }
      },
    );

    return () => {
      cancelled = true;
      cancel();
    };
  }, [url, kind, maxDim, active, near, deferCold, options?.bytes, options?.knownMaxDim, held]);

  if (!url || !active || !near) return { src: undefined, near: false, failed: false, missing: false };
  if (state?.url !== url) return { src: undefined, near: true, failed: false, missing: false };
  return { src: state.src, near: true, failed: state.failed, missing: state.missing, passthrough: state.passthrough, duration: state.duration };
}
