// Zero-decode binary header reader for canvas media dimensions (PNG, JPEG, WebP, GIF, MP4/MOV, SVG).
// Sniffs file signatures rather than trusting extensions, reads only the header bytes needed via FileHandle.read(),
// and caches results keyed by file path + size:mtimeMs:ctimeMs:ino in a bounded LRU so canvas_board stays near-zero cost.
import type { Stats } from "node:fs";
import { open, stat, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { exifOrientation } from "../image/picture.ts";

export interface MediaDimensions {
  width: number;
  height: number;
}

const MAX_CACHE = 500;
const MAX_DIMENSION = 1_000_000;
const MAX_CHUNKS = 2048;
const MAX_BOXES = 512;
const MAX_EXIF_BYTES = 65_536;
const SVG_PROBE_BYTES = 4096;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MP4_BOXES = new Set(["ftyp", "moov", "mdat", "free", "wide", "skip", "pnot"]);
const VIDEO_SAMPLE_ENTRIES = new Set(["avc1", "avc3", "hev1", "hvc1", "vp09", "av01", "mp4v"]);

const cache = new Map<string, { key: string; dimensions: MediaDimensions }>();

function cacheGet(file: string, key: string): MediaDimensions | undefined {
  const entry = cache.get(file);
  if (!entry || entry.key !== key) return undefined;
  cache.delete(file);
  cache.set(file, entry);
  return entry.dimensions;
}

function cacheSet(file: string, key: string, dimensions: MediaDimensions): void {
  cache.delete(file);
  cache.set(file, { key, dimensions });
  while (cache.size > MAX_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** Drops cached media dimensions for files under `root` (or all entries when omitted). */
export function clearDimensionsCache(root?: string): void {
  if (!root) {
    cache.clear();
    return;
  }
  const resolved = path.resolve(root);
  const prefix = resolved.endsWith(path.sep) ? resolved : `${resolved}${path.sep}`;
  for (const file of cache.keys()) {
    if (file === resolved || file.startsWith(prefix)) cache.delete(file);
  }
}

/**
 * Reads pixel dimensions from an image or video file's header without decoding pixels.
 * Pass `info` when the caller already ran `stat()` to avoid a redundant syscall.
 * Unknown, malformed, or unreadable files return `undefined`.
 */
export async function readMediaDimensions(file: string, info?: Stats): Promise<MediaDimensions | undefined> {
  const resolved = path.resolve(file);
  try {
    const stats = info ?? (await stat(resolved));
    if (!stats.isFile() || stats.size <= 0) {
      cache.delete(resolved);
      return undefined;
    }
    const key = `${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}:${stats.ino}`;
    const cached = cacheGet(resolved, key);
    if (cached) return cached;
    const handle = await open(resolved, "r");
    try {
      const dimensions = valid(await parse(handle, stats.size));
      if (dimensions) cacheSet(resolved, key, dimensions);
      else cache.delete(resolved);
      return dimensions;
    } finally {
      await handle.close();
    }
  } catch {
    cache.delete(resolved);
    return undefined;
  }
}

async function parse(handle: FileHandle, size: number): Promise<MediaDimensions | undefined> {
  const head = await read(handle, 0, Math.min(size, 64));
  const ascii = (start: number, end: number) => (head.length >= end ? head.subarray(start, end).toString("ascii") : "");

  if (head.length >= 24 && head.subarray(0, 8).equals(PNG_SIGNATURE) && ascii(12, 16) === "IHDR") {
    return png(handle, size, { width: head.readUInt32BE(16), height: head.readUInt32BE(20) });
  }
  if (head.length >= 10 && (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a")) {
    return { width: head.readUInt16LE(6), height: head.readUInt16LE(8) };
  }
  if (head.length >= 25 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") {
    return webp(head);
  }
  if (head.length >= 4 && head[0] === 0xff && head[1] === 0xd8) {
    return jpeg(handle, size);
  }
  if (head.length >= 8 && MP4_BOXES.has(ascii(4, 8))) {
    return mp4(handle, size);
  }
  if (looksLikeMarkup(head)) {
    const snippet = size <= head.length ? head : await read(handle, 0, Math.min(size, SVG_PROBE_BYTES));
    return svg(snippet.toString("utf8"));
  }
  return undefined;
}

const PNG_WINDOW_BYTES = 32_768;

async function png(handle: FileHandle, size: number, dimensions: MediaDimensions): Promise<MediaDimensions | undefined> {
  // Buffered chunk scanner: reads up to 32 KB windows for small chunks (metadata + typical 8-16 KB IDAT chunks)
  // while jumping cleanly past huge chunks with 8-byte header reads, avoiding hundreds of tiny preads per PNG.
  let offset = 8;
  let windowBuf: Buffer = Buffer.alloc(0);
  let windowStart = 0;
  let windowEnd = 0;
  let lastChunkSize = 0;

  const sliceOrRead = async (pos: number, len: number, prefetch: boolean): Promise<Buffer> => {
    if (pos >= windowStart && pos + len <= windowEnd) {
      return windowBuf.subarray(pos - windowStart, pos - windowStart + len);
    }
    const want = prefetch ? Math.min(Math.max(len, PNG_WINDOW_BYTES), size - pos) : Math.min(len, size - pos);
    const buf = await read(handle, pos, want);
    if (prefetch) {
      windowBuf = buf;
      windowStart = pos;
      windowEnd = pos + buf.length;
      return buf.subarray(0, Math.min(len, buf.length));
    }
    return buf;
  };

  for (let steps = 0; steps < MAX_CHUNKS && offset + 12 <= size; steps++) {
    const header = await sliceOrRead(offset, 8, lastChunkSize < PNG_WINDOW_BYTES);
    if (header.length < 8) return undefined;
    const length = header.readUInt32BE(0);
    const type = header.subarray(4, 8).toString("ascii");
    const next = offset + 12 + length;
    if (next > size || next <= offset) return undefined;
    if (type === "eXIf") {
      const payload = await sliceOrRead(offset + 8, Math.min(length, MAX_EXIF_BYTES), false);
      return oriented(dimensions, exifOrientation(payload));
    }
    if (type === "IEND") return dimensions;
    lastChunkSize = length;
    offset = next;
  }
  return dimensions;
}

function webp(head: Buffer): MediaDimensions | undefined {
  const chunk = head.subarray(12, 16).toString("ascii");
  if (chunk === "VP8 ") {
    if (head.length < 30 || head[23] !== 0x9d || head[24] !== 0x01 || head[25] !== 0x2a) return undefined;
    return { width: head.readUInt16LE(26) & 0x3fff, height: head.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === "VP8L") {
    if (head.length < 25 || head[20] !== 0x2f) return undefined;
    const bits = head.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === "VP8X") {
    if (head.length < 30) return undefined;
    return { width: head.readUIntLE(24, 3) + 1, height: head.readUIntLE(27, 3) + 1 };
  }
  return undefined;
}

async function jpeg(handle: FileHandle, size: number): Promise<MediaDimensions | undefined> {
  let offset = 2;
  let orientation = 1;
  for (let steps = 0; steps < MAX_CHUNKS && offset + 4 <= size; steps++) {
    const segment = await read(handle, offset, Math.min(9, size - offset));
    if (segment.length < 2 || segment[0] !== 0xff) return undefined;
    const marker = segment[1]!;
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    // Standalone markers without length: TEM (01) and RST0-RST7 (D0-D7); SOI (D8), EOI (D9), SOS (DA) stop header scan.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      offset += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return undefined;
    if (segment.length < 4) return undefined;
    const length = segment.readUInt16BE(2);
    if (length < 2 || offset + 2 + length > size) return undefined;
    if (marker === 0xe1 && length >= 8 && (await read(handle, offset + 4, 6)).toString("latin1") === "Exif\0\0") {
      orientation = exifOrientation(await read(handle, offset + 10, Math.min(length - 8, MAX_EXIF_BYTES))) ?? orientation;
    }
    // SOF0-SOF15 carry frame dimensions; DHT (C4), JPG (C8), and DAC (CC) share the range.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 7 || segment.length < 9) return undefined;
      return oriented({ width: segment.readUInt16BE(7), height: segment.readUInt16BE(5) }, orientation);
    }
    offset += 2 + length;
  }
  return undefined;
}

function oriented(dimensions: MediaDimensions, orientation = 1): MediaDimensions {
  // Browsers apply EXIF orientation; values 5-8 swap width and height.
  return orientation >= 5 && orientation <= 8 ? { width: dimensions.height, height: dimensions.width } : dimensions;
}

async function mp4(handle: FileHandle, size: number): Promise<MediaDimensions | undefined> {
  const moov = await findBox(handle, 0, size, "moov");
  if (!moov) return undefined;
  for (let offset = moov.start, steps = 0; steps < MAX_BOXES && offset < moov.end; steps++) {
    const trak = await findBox(handle, offset, moov.end, "trak");
    if (!trak) return undefined;
    let rotated = false;
    const tkhd = await findBox(handle, trak.start, trak.end, "tkhd");
    if (tkhd && tkhd.end - tkhd.start >= 84) {
      const version = (await read(handle, tkhd.start, 1))[0];
      const matrixAt = tkhd.start + (version === 1 ? 52 : 40);
      if (matrixAt + 44 <= tkhd.end) {
        const matrix = await read(handle, matrixAt, 44);
        if (matrix.length === 44) {
          const width = Math.round(matrix.readUInt32BE(36) / 65536);
          const height = Math.round(matrix.readUInt32BE(40) / 65536);
          // A ±90° display matrix (a = 0, d = 0, b != 0, c != 0) displays the stored frame rotated.
          rotated = matrix.readInt32BE(0) === 0 && matrix.readInt32BE(16) === 0 && matrix.readInt32BE(4) !== 0 && matrix.readInt32BE(12) !== 0;
          if (width > 0 && height > 0) return rotated ? { width: height, height: width } : { width, height };
        }
      }
    }
    // Fallback to visual sample entry dimensions (avc1/hev1/vp09/av01) when tkhd omits track dimensions.
    const stsdDims = await mp4SampleEntryDimensions(handle, trak.start, trak.end);
    if (stsdDims) return rotated ? { width: stsdDims.height, height: stsdDims.width } : stsdDims;
    offset = trak.end;
  }
  return undefined;
}

async function mp4SampleEntryDimensions(handle: FileHandle, start: number, end: number): Promise<MediaDimensions | undefined> {
  const mdia = await findBox(handle, start, end, "mdia");
  const minf = mdia && (await findBox(handle, mdia.start, mdia.end, "minf"));
  const stbl = minf && (await findBox(handle, minf.start, minf.end, "stbl"));
  const stsd = stbl && (await findBox(handle, stbl.start, stbl.end, "stsd"));
  if (!stsd || stsd.end - stsd.start < 44) return undefined;
  // FullBox header (4 bytes version/flags) + entry_count (4 bytes), then sample entries.
  const entryAt = stsd.start + 8;
  const entry = await read(handle, entryAt, Math.min(40, stsd.end - entryAt));
  if (entry.length < 36) return undefined;
  const codec = entry.subarray(4, 8).toString("ascii");
  if (!VIDEO_SAMPLE_ENTRIES.has(codec)) return undefined;
  // VisualSampleEntry: 8 header + 6 reserved + 2 data_ref_idx + 16 pre_defined/reserved = width at +32, height at +34.
  return { width: entry.readUInt16BE(32), height: entry.readUInt16BE(34) };
}

async function findBox(handle: FileHandle, start: number, end: number, type: string): Promise<{ start: number; end: number } | undefined> {
  for (let offset = start, steps = 0; steps < MAX_BOXES && offset + 8 <= end; steps++) {
    const header = await read(handle, offset, Math.min(16, end - offset));
    if (header.length < 8) return undefined;
    let length = header.readUInt32BE(0);
    let body = 8;
    if (length === 1) {
      if (header.length < 16) return undefined;
      const extended = header.readBigUInt64BE(8);
      if (extended > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
      length = Number(extended);
      body = 16;
    } else if (length === 0) {
      length = end - offset;
    }
    if (length < body || offset + length > end) return undefined;
    if (header.subarray(4, 8).toString("ascii") === type) return { start: offset + body, end: offset + length };
    offset += length;
  }
  return undefined;
}

function looksLikeMarkup(head: Buffer): boolean {
  let at = head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf ? 3 : 0;
  while (at < head.length && (head[at] === 0x20 || head[at] === 0x09 || head[at] === 0x0a || head[at] === 0x0d)) at++;
  return at < head.length && head[at] === 0x3c; // '<'
}

function svg(text: string): MediaDimensions | undefined {
  const tag = /<svg\b([^>]*)>/i.exec(text)?.[1];
  if (!tag) return undefined;
  const attr = (name: string): string | undefined => {
    const match = new RegExp(`(?:^|[\\s/])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(tag);
    return match?.[1] ?? match?.[2];
  };
  const px = (raw: string | undefined): number | undefined => {
    if (!raw) return undefined;
    const match = /^\s*(\d+(?:\.\d+)?)\s*(px)?\s*$/i.exec(raw);
    if (!match) return undefined;
    const value = Number(match[1]);
    return Number.isFinite(value) && value > 0 ? value : undefined;
  };
  const width = px(attr("width"));
  const height = px(attr("height"));
  if (width !== undefined && height !== undefined) return { width: Math.round(width), height: Math.round(height) };
  const viewBox = attr("viewBox");
  if (viewBox) {
    const parts = viewBox
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (parts.length === 4 && parts.every(Number.isFinite) && parts[2]! > 0 && parts[3]! > 0) {
      const vw = parts[2]!;
      const vh = parts[3]!;
      if (width !== undefined) return { width: Math.round(width), height: Math.max(1, Math.round((width * vh) / vw)) };
      if (height !== undefined) return { width: Math.max(1, Math.round((height * vw) / vh)), height: Math.round(height) };
      return { width: Math.round(vw), height: Math.round(vh) };
    }
  }
  return undefined;
}

async function read(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
}

function valid(dimensions: MediaDimensions | undefined): MediaDimensions | undefined {
  return dimensions &&
    Number.isInteger(dimensions.width) &&
    Number.isInteger(dimensions.height) &&
    dimensions.width > 0 &&
    dimensions.height > 0 &&
    dimensions.width <= MAX_DIMENSION &&
    dimensions.height <= MAX_DIMENSION
    ? dimensions
    : undefined;
}
