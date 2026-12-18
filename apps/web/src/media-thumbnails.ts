// Bounded image and video WebP thumbnails with shared IntersectionObserver tracking,
// concurrency caps, persistent CacheStorage, and a ref-counted in-memory Object URL LRU.
import { type RefObject, useEffect, useState } from "react";
import { PIXEL_ART } from "./ui/index.ts";

const THUMB_MAX = 320;
const SMALL_IMAGE_BYTES = 32 * 1024;
const IMAGE_CONCURRENCY = 4;
const VIDEO_CONCURRENCY = 2;
const VIDEO_TIMEOUT_MS = 4_000;
const THUMB_CACHE = "omg-thumbnails-v1";
const MAX_CACHE_ENTRIES = 300;
const PRUNE_EVERY = 25;
const MAX_MEM_ENTRIES = 96;
const MAX_MEM_BYTES = 4 * 1024 * 1024;
const MAX_BYPASS_ENTRIES = 512;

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

// --- Shared IntersectionObserver pool (one observer per rootMargin) ---

interface ElementCallbacks {
  callbacks: Set<(intersecting: boolean) => void>;
  last?: boolean;
}

interface ObserverEntry {
  observer: IntersectionObserver;
  callbacks: Map<Element, ElementCallbacks>;
}

const observers = new Map<string, ObserverEntry>();

function observeViewport(element: Element, rootMargin: string, callback: (intersecting: boolean) => void): () => void {
  if (typeof IntersectionObserver === "undefined") {
    callback(true);
    return () => {};
  }
  let entry = observers.get(rootMargin);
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
      { rootMargin },
    );
    entry = { observer, callbacks };
    observers.set(rootMargin, entry);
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
    const current = observers.get(rootMargin);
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
      observers.delete(rootMargin);
    }
  };
  if (rec.last !== undefined) callback(rec.last);
  return stop;
}

/**
 * Tracks whether `ref` is within `rootMargin` of the viewport using a shared IntersectionObserver.
 * With `trackExit: true`, flips back to `false` when scrolled away so offscreen tiles can free bitmaps/decoders.
 */
export function useNearViewport(
  ref: RefObject<Element | null>,
  options?: { rootMargin?: string; trackExit?: boolean; enabled?: boolean },
): boolean {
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
    let stopped = false;
    let stop: (() => void) | undefined;
    stop = observeViewport(element, rootMargin, (intersecting) => {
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
  }, [ref, rootMargin, trackExit, enabled]);

  return enabled && near;
}

// --- Persistent CacheStorage helpers (shared with 3D stills) ---

const cacheWrites = new Map<string, number>();

/** Reads a cached Blob by request key from `CacheStorage`, returning undefined when unavailable or absent. */
export async function readCachedBlob(cacheName: string, key: string): Promise<Blob | undefined> {
  if (typeof caches === "undefined") return undefined;
  try {
    const cache = await caches.open(cacheName);
    const match = await cache.match(key);
    return match ? await match.blob() : undefined;
  } catch {
    return undefined;
  }
}

/** Writes `blob` to `CacheStorage` under `key` and periodically prunes oldest entries past `maxEntries`. */
export async function writeCachedBlob(cacheName: string, key: string, blob: Blob, maxEntries: number): Promise<void> {
  if (typeof caches === "undefined") return;
  try {
    const cache = await caches.open(cacheName);
    await cache.put(
      key,
      new Response(blob, {
        headers: {
          "content-type": blob.type || "image/webp",
          "cache-control": "private, max-age=31536000, immutable",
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

// --- Bounded ref-counted in-memory Object URL LRU ---

interface MemEntry {
  objectUrl: string;
  bytes: number;
  refs: number;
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

function acquireExistingMem(key: string): string | undefined {
  const entry = memCache.get(key);
  if (!entry) return undefined;
  // Touch to MRU position.
  memCache.delete(key);
  memCache.set(key, entry);
  entry.refs += 1;
  return entry.objectUrl;
}

function acquireMem(key: string, blob: Blob): string {
  const existing = acquireExistingMem(key);
  if (existing) return existing;
  const objectUrl = URL.createObjectURL(blob);
  const bytes = blob.size;
  memCache.set(key, { objectUrl, bytes, refs: 1 });
  memBytes += bytes;
  evictMem();
  return objectUrl;
}

function releaseMem(key: string): void {
  const entry = memCache.get(key);
  if (!entry) return;
  entry.refs = Math.max(0, entry.refs - 1);
  evictMem();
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

interface ImageHeader {
  width?: number;
  height?: number;
  animated?: boolean;
}

/** Reads dimensions and animation flags from PNG/WebP/JPEG headers without decoding full pixel buffers. */
async function inspectImageHeader(blob: Blob): Promise<ImageHeader> {
  const head = new Uint8Array(await blob.slice(0, 65_536).arrayBuffer());
  if (head.length < 12) return {};
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);

  // PNG: 8-byte signature + IHDR + chunks up to IDAT (acTL marks APNG).
  if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 && head.length >= 24) {
    const width = view.getUint32(16);
    const height = view.getUint32(20);
    let animated = false;
    let offset = 8;
    while (offset + 8 <= head.length) {
      const length = view.getUint32(offset);
      const type = view.getUint32(offset + 4);
      if (type === 0x6163544c) {
        // acTL
        animated = true;
        break;
      }
      if (type === 0x49444154) break; // IDAT
      offset += 12 + length;
      if (length > head.length) break;
    }
    return { width, height, animated };
  }

  // WebP: RIFF....WEBP
  if (head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46 && head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50 && head.length >= 30) {
    const chunk = view.getUint32(12);
    if (chunk === 0x56503858) {
      // VP8X: bit 1 of flags byte indicates animated WebP.
      const animated = (head[20]! & 0x02) !== 0;
      const width = 1 + (head[24]! | (head[25]! << 8) | (head[26]! << 16));
      const height = 1 + (head[27]! | (head[28]! << 8) | (head[29]! << 16));
      return { width, height, animated };
    }
    if (chunk === 0x56503820 && head[23] === 0x9d && head[24] === 0x01 && head[25] === 0x2a) {
      return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
    }
    if (chunk === 0x5650384c && head[20] === 0x2f) {
      const bits = view.getUint32(21, true);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
  }

  // JPEG: FF D8 ... SOF0/SOF1/SOF2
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
        return { height: view.getUint16(offset + 5), width: view.getUint16(offset + 7) };
      }
      offset += 2 + segmentLength;
    }
  }

  return {};
}

async function encodeDrawable(source: CanvasImageSource, width: number, height: number): Promise<Blob> {
  if (typeof OffscreenCanvas !== "undefined" && typeof OffscreenCanvas.prototype.convertToBlob === "function") {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");
    if (context) {
      context.drawImage(source, 0, 0, width, height);
      try {
        return await canvas.convertToBlob({ type: "image/webp", quality: 0.8 });
      } catch {
        return await canvas.convertToBlob({ type: "image/png" });
      }
    }
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  try {
    const context = canvas.getContext("2d");
    if (!context) throw new Error("2D canvas unavailable");
    context.drawImage(source, 0, 0, width, height);
    const webp = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", 0.8));
    if (webp) return webp;
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (png) return png;
    throw new Error("Thumbnail encoding failed");
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

function fitBounds(width: number, height: number, max: number): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= max) return { width, height };
  const scale = max / longest;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

type ThumbResult = { kind: "blob"; blob: Blob } | { kind: "passthrough" };

async function generateImageThumb(url: string, cacheKey: string, versioned: boolean, signal: AbortSignal): Promise<ThumbResult> {
  if (versioned) {
    const cached = await readCachedBlob(THUMB_CACHE, cacheKey);
    if (cached) return { kind: "blob", blob: cached };
  }
  return imageSemaphore.run(async () => {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const blob = await response.blob();
    if (blob.size <= SMALL_IMAGE_BYTES || blob.type === "image/gif" || blob.type === "image/svg+xml") {
      rememberBypass(url);
      return { kind: "passthrough" };
    }
    const header = await inspectImageHeader(blob);
    if (header.animated || (header.width && header.height && Math.max(header.width, header.height) <= PIXEL_ART)) {
      rememberBypass(url);
      return { kind: "passthrough" };
    }
    if (typeof createImageBitmap !== "function") {
      rememberBypass(url);
      return { kind: "passthrough" };
    }
    const resizeOptions: ImageBitmapOptions | undefined =
      header.width && header.height && Math.max(header.width, header.height) > THUMB_MAX
        ? header.width >= header.height
          ? { resizeWidth: THUMB_MAX, resizeQuality: "medium" }
          : { resizeHeight: THUMB_MAX, resizeQuality: "medium" }
        : undefined;
    const bitmap = resizeOptions ? await createImageBitmap(blob, resizeOptions) : await createImageBitmap(blob);
    try {
      if (!resizeOptions && Math.max(bitmap.width, bitmap.height) <= PIXEL_ART) {
        rememberBypass(url);
        return { kind: "passthrough" };
      }
      const target = fitBounds(bitmap.width, bitmap.height, THUMB_MAX);
      const encoded = await encodeDrawable(bitmap, target.width, target.height);
      const result = encoded.size < blob.size ? encoded : blob;
      if (versioned) void writeCachedBlob(THUMB_CACHE, cacheKey, result, MAX_CACHE_ENTRIES);
      return { kind: "blob", blob: result };
    } finally {
      bitmap.close();
    }
  }, signal);
}

/** Captures a single 320px WebP poster frame and immediately tears down the `<video>` hardware decoder. */
async function generateVideoThumb(url: string, cacheKey: string, versioned: boolean, signal: AbortSignal): Promise<ThumbResult> {
  if (versioned) {
    const cached = await readCachedBlob(THUMB_CACHE, cacheKey);
    if (cached) return { kind: "blob", blob: cached };
  }
  return videoSemaphore.run(async () => {
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const ready = await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (error?: unknown) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          if (error) reject(error);
          else resolve();
        };
        const onAbort = () => finish(new DOMException("Aborted", "AbortError"));
        signal.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => finish(new Error("Video thumbnail timed out")), VIDEO_TIMEOUT_MS);

        let sought = false;
        let seekDone = false;
        const captureWhenReady = () => {
          if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) finish();
        };
        video.onloadedmetadata = () => {
          const target = Number.isFinite(video.duration) && video.duration > 0 ? Math.min(0.1, video.duration / 4) : 0;
          if (target > 0) {
            sought = true;
            try {
              video.currentTime = target;
            } catch {
              sought = false;
              captureWhenReady();
            }
          } else {
            captureWhenReady();
          }
        };
        video.onseeked = () => {
          seekDone = true;
          captureWhenReady();
        };
        video.onloadeddata = () => {
          if (!sought || seekDone) captureWhenReady();
        };
        video.oncanplay = () => {
          if (!sought || seekDone) captureWhenReady();
        };
        video.onerror = () => finish(new Error("Video failed to decode"));
        video.src = url;
        video.load();
      });
      void ready;
      const target = fitBounds(video.videoWidth, video.videoHeight, THUMB_MAX);
      const blob = await encodeDrawable(video, target.width, target.height);
      if (versioned) void writeCachedBlob(THUMB_CACHE, cacheKey, blob, MAX_CACHE_ENTRIES);
      return { kind: "blob", blob };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      video.onloadedmetadata = null;
      video.onloadeddata = null;
      video.oncanplay = null;
      video.onseeked = null;
      video.onerror = null;
      video.pause();
      video.removeAttribute("src");
      video.src = "";
      video.load();
    }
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
): { promise: Promise<ThumbResult>; cancel: () => void } {
  let entry = inFlight.get(key);
  if (!entry) {
    const controller = new AbortController();
    const promise = (
      kind === "image"
        ? generateImageThumb(url, cacheKey, versioned, controller.signal)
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

/**
 * Loads a bounded WebP thumbnail for `url` while `ref` is near the viewport, releasing its Object URL
 * reference when scrolled away. Small/pixel-art/GIF/APNG/SVG images pass through untouched.
 */
export function useMediaThumbnail(
  ref: RefObject<Element | null>,
  url: string | undefined,
  kind: "image" | "video",
  options?: { bytes?: number; rootMargin?: string; trackExit?: boolean; active?: boolean },
): { src: string | undefined; failed: boolean } {
  const active = options?.active ?? true;
  const near = useNearViewport(ref, {
    rootMargin: options?.rootMargin ?? "160px",
    trackExit: options?.trackExit ?? true,
    enabled: Boolean(url) && active,
  });
  const [state, setState] = useState<{ url: string; src?: string; failed: boolean }>();

  useEffect(() => {
    if (!url || !active || !near) {
      setState(undefined);
      return;
    }
    const info = urlInfo(url);
    if (kind === "image" && (isBypassExtension(info.path) || (options?.bytes !== undefined && options.bytes <= SMALL_IMAGE_BYTES) || bypassedUrls.has(url))) {
      setState({ url, src: url, failed: false });
      return;
    }

    const memKey = `${kind}:${info.absolute}`;
    const existing = acquireExistingMem(memKey);
    if (existing) {
      setState({ url, src: existing, failed: false });
      return () => releaseMem(memKey);
    }

    setState(undefined);
    let cancelled = false;
    let heldKey: string | undefined;
    const { promise, cancel } = requestThumb(memKey, url, kind, info.absolute, info.versioned);

    promise.then(
      (result) => {
        if (cancelled) return;
        if (result.kind === "passthrough") {
          setState({ url, src: url, failed: false });
          return;
        }
        heldKey = memKey;
        const objectUrl = acquireMem(memKey, result.blob);
        setState({ url, src: objectUrl, failed: false });
      },
      (cause: unknown) => {
        if (cancelled || (cause instanceof DOMException && cause.name === "AbortError")) return;
        setState({ url, src: undefined, failed: true });
      },
    );

    return () => {
      cancelled = true;
      cancel();
      if (heldKey) releaseMem(heldKey);
    };
  }, [url, kind, active, near, options?.bytes]);

  if (!url || !active || !near) return { src: undefined, failed: false };
  if (state?.url !== url) return { src: undefined, failed: false };
  return { src: state.src, failed: state.failed };
}
