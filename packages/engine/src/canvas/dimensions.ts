// Zero-decode binary header reader for canvas media dimensions (PNG, JPEG, WebP, GIF, MP4/MOV, SVG).
// Sniffs file signatures rather than trusting extensions, reads only the header/tail bytes needed via FileHandle.read(),
// and caches results (plus definitively recognized non-dimension containers like GLB/WAV/MP3/OGG/FLAC/FBX) keyed by
// file path + size:mtimeMs:ctimeMs:ino in a bounded LRU so canvas_board stays near-zero cost.
import type { Stats } from "node:fs";
import { open, stat, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { crc32 } from "node:zlib";
import { exifOrientation } from "../image/picture.ts";

export interface MediaDimensions {
  width: number;
  height: number;
}

type ParseResult =
  | { kind: "dimensions"; dimensions: MediaDimensions }
  | { kind: "unsupported" }
  | { kind: "error" };

const MAX_CACHE = 4_000;
const MAX_DIMENSION = 1_000_000;
const MAX_CHUNKS = 2048;
const MAX_BOXES = 512;
const MAX_EXIF_BYTES = 65_536;
const PROBE_HEAD_BYTES = 4_096;
const PNG_TAIL_BYTES = 262_144;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_EXIF_TAG = Buffer.from("eXIf", "ascii");
const MP4_BOXES = new Set(["ftyp", "moov", "mdat", "free", "wide", "skip", "pnot"]);
const MP4_NON_VIDEO_HANDLERS = new Set(["soun", "meta", "sbtl", "text", "tmcd", "hint", "odsm", "sdsm", "mdir"]);
const VIDEO_SAMPLE_ENTRIES = new Set(["avc1", "avc3", "hev1", "hvc1", "vp09", "av01", "mp4v"]);

// `null` records a definitively recognized non-dimension container (e.g. GLB, WAV, MP3); parse errors are never cached.
const cache = new Map<string, { key: string; dimensions: MediaDimensions | null }>();

function cacheGet(file: string, key: string): MediaDimensions | null | undefined {
  const entry = cache.get(file);
  if (!entry || entry.key !== key) return undefined;
  cache.delete(file);
  cache.set(file, entry);
  return entry.dimensions;
}

function cacheSet(file: string, key: string, dimensions: MediaDimensions | null): void {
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
    if (cached !== undefined) return cached ?? undefined;
    const handle = await open(resolved, "r");
    try {
      const parsed = await parse(handle, stats.size);
      if (parsed.kind === "dimensions") {
        const dimensions = valid(parsed.dimensions);
        if (dimensions) {
          cacheSet(resolved, key, dimensions);
          return dimensions;
        }
        cache.delete(resolved);
        return undefined;
      }
      if (parsed.kind === "unsupported") {
        cacheSet(resolved, key, null);
        return undefined;
      }
      cache.delete(resolved);
      return undefined;
    } finally {
      await handle.close();
    }
  } catch {
    cache.delete(resolved);
    return undefined;
  }
}

function isKnownUnsupportedSignature(head: Buffer, size: number, ascii: (start: number, end: number) => string): boolean {
  // Definitively recognized non-dimension containers with intact header fields (never truncated/corrupt media).
  if (head.length >= 12 && ascii(0, 4) === "glTF") {
    const version = head.readUInt32LE(4);
    const totalLength = head.readUInt32LE(8);
    return version >= 1 && totalLength >= 12 && totalLength <= size;
  }
  if (head.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE" && head.readUInt32LE(4) >= 4) return true;
  if (head.length >= 5 && ascii(0, 4) === "OggS" && head[4] === 0) return true;
  if (head.length >= 8 && ascii(0, 4) === "fLaC") return true;
  if (
    head.length >= 10 &&
    ascii(0, 3) === "ID3" &&
    head[3]! < 0xff &&
    head[4]! < 0xff &&
    (head[6]! & 0x80) === 0 &&
    (head[7]! & 0x80) === 0 &&
    (head[8]! & 0x80) === 0 &&
    (head[9]! & 0x80) === 0
  ) {
    return true;
  }
  if (head.length >= 21 && ascii(0, 20) === "Kaydara FBX Binary  " && head[20] === 0) return true;
  if (
    size >= 128 &&
    head.length >= 4 &&
    head[0] === 0xff &&
    (head[1]! & 0xe0) === 0xe0 &&
    (head[1]! & 0x18) !== 0x08 &&
    (head[1]! & 0x06) !== 0x00 &&
    (head[2]! & 0xf0) !== 0xf0 &&
    (head[2]! & 0x0c) !== 0x0c
  ) {
    return true;
  }
  return false;
}

async function parse(handle: FileHandle, size: number): Promise<ParseResult> {
  const head = await read(handle, 0, Math.min(size, PROBE_HEAD_BYTES));
  const ascii = (start: number, end: number) => (head.length >= end ? head.subarray(start, end).toString("ascii") : "");

  if (head.length >= 24 && head.subarray(0, 8).equals(PNG_SIGNATURE) && ascii(12, 16) === "IHDR") {
    return png(handle, head, size, { width: head.readUInt32BE(16), height: head.readUInt32BE(20) });
  }
  if (head.length >= 10 && (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a")) {
    return { kind: "dimensions", dimensions: { width: head.readUInt16LE(6), height: head.readUInt16LE(8) } };
  }
  if (head.length >= 25 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") {
    const dims = webp(head);
    return dims ? { kind: "dimensions", dimensions: dims } : { kind: "error" };
  }
  if (head.length >= 4 && head[0] === 0xff && head[1] === 0xd8) {
    const dims = await jpeg(handle, head, size);
    return dims ? { kind: "dimensions", dimensions: dims } : { kind: "error" };
  }
  if (head.length >= 8 && MP4_BOXES.has(ascii(4, 8))) {
    return mp4(handle, size);
  }
  if (isKnownUnsupportedSignature(head, size, ascii)) {
    return { kind: "unsupported" };
  }
  if (looksLikeMarkup(head)) {
    const dims = svg(head.toString("utf8"));
    return dims ? { kind: "dimensions", dimensions: dims } : { kind: "error" };
  }
  return { kind: "error" };
}

async function readFromHeadOrHandle(handle: FileHandle, head: Buffer, position: number, length: number): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  if (position + length <= head.length) return head.subarray(position, position + length);
  return read(handle, position, length);
}

function endsWithPngIend(tail: Buffer): boolean {
  return tail.length >= 12 && tail.readUInt32BE(tail.length - 12) === 0 && tail.subarray(tail.length - 8, tail.length - 4).toString("ascii") === "IEND";
}

/**
 * Finds a CRC- and chunk-chain-verified post-IDAT `eXIf` chunk in a PNG's trailing bytes so large PNGs never need
 * to walk thousands of `IDAT` chunks one `pread()` at a time.
 */
function findTrailingPngExif(tail: Buffer): number | undefined {
  for (let searchFrom = 4; searchFrom < tail.length; ) {
    const pos = tail.indexOf(PNG_EXIF_TAG, searchFrom);
    if (pos < 0) return undefined;
    const chunkStart = pos - 4;
    const length = tail.readUInt32BE(chunkStart);
    const dataStart = pos + 4;
    const crcStart = dataStart + length;
    if (crcStart >= dataStart && crcStart + 4 <= tail.length) {
      const expectedCrc = tail.readUInt32BE(crcStart);
      if (crc32(tail.subarray(pos, crcStart)) === expectedCrc && chainsToPngIend(tail, crcStart + 4)) {
        return exifOrientation(tail.subarray(dataStart, dataStart + Math.min(length, MAX_EXIF_BYTES)));
      }
    }
    searchFrom = pos + 1;
  }
  return undefined;
}

function chainsToPngIend(buffer: Buffer, start: number): boolean {
  let offset = start;
  for (let steps = 0; steps < MAX_CHUNKS && offset + 12 <= buffer.length; steps++) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString("ascii");
    const next = offset + 12 + length;
    if (next > buffer.length || next <= offset) return false;
    if (type === "IEND") return length === 0;
    offset = next;
  }
  return false;
}

async function png(handle: FileHandle, head: Buffer, size: number, dimensions: MediaDimensions): Promise<ParseResult> {
  let offset = 8;
  for (let steps = 0; steps < MAX_CHUNKS && offset + 12 <= size; steps++) {
    const header = await readFromHeadOrHandle(handle, head, offset, 8);
    if (header.length < 8) return { kind: "error" };
    const length = header.readUInt32BE(0);
    const type = header.subarray(4, 8).toString("ascii");
    if (steps === 0 && (type !== "IHDR" || length !== 13)) return { kind: "error" };
    const next = offset + 12 + length;
    if (next > size || next <= offset) return { kind: "error" };
    if (type === "eXIf") {
      const exif = await readFromHeadOrHandle(handle, head, offset + 8, Math.min(length, MAX_EXIF_BYTES));
      return { kind: "dimensions", dimensions: oriented(dimensions, exifOrientation(exif)) };
    }
    if (type === "IEND") return { kind: "dimensions", dimensions };
    if (type === "IDAT") {
      // PNG spec (§11.3.7) forbids eXIf between IDAT chunks; inspect only the trailing window after IDAT when IEND is intact.
      if (size <= head.length) {
        offset = next;
        continue;
      }
      const tailStart = Math.max(next, size - PNG_TAIL_BYTES);
      if (tailStart < size) {
        const tail = await read(handle, tailStart, size - tailStart);
        if (!endsWithPngIend(tail)) {
          // Missing IEND at EOF (e.g. truncated/in-progress PNG): fall back to chunk walk so malformed bounds return error.
          offset = next;
          continue;
        }
        const orientation = findTrailingPngExif(tail);
        if (orientation !== undefined) {
          return { kind: "dimensions", dimensions: oriented(dimensions, orientation) };
        }
        return { kind: "dimensions", dimensions };
      }
      // File ended right after IDAT without IEND; treat as incomplete/error rather than caching.
      return { kind: "error" };
    }
    offset = next;
  }
  return { kind: "dimensions", dimensions };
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

async function jpeg(handle: FileHandle, head: Buffer, size: number): Promise<MediaDimensions | undefined> {
  let offset = 2;
  let orientation = 1;
  for (let steps = 0; steps < MAX_CHUNKS && offset + 4 <= size; steps++) {
    const segment = await readFromHeadOrHandle(handle, head, offset, Math.min(9, size - offset));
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
    if (marker === 0xe1 && length >= 8 && (await readFromHeadOrHandle(handle, head, offset + 4, 6)).toString("latin1") === "Exif\0\0") {
      orientation = exifOrientation(await readFromHeadOrHandle(handle, head, offset + 10, Math.min(length - 8, MAX_EXIF_BYTES))) ?? orientation;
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

async function readBoxHeader(
  handle: FileHandle,
  offset: number,
  end: number,
): Promise<{ type: string; start: number; end: number } | undefined> {
  if (offset + 8 > end) return undefined;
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
  return { type: header.subarray(4, 8).toString("ascii"), start: offset + body, end: offset + length };
}

async function mp4TrackHandler(handle: FileHandle, start: number, end: number): Promise<string | undefined> {
  const mdia = await findBox(handle, start, end, "mdia");
  const hdlr = mdia && (await findBox(handle, mdia.start, mdia.end, "hdlr"));
  if (!hdlr || hdlr.end - hdlr.start < 12) return undefined;
  // HandlerBox (ISO 14496-12 §8.4.3): 4-byte version/flags + 4-byte pre_defined + 4-byte handler_type.
  const tag = await read(handle, hdlr.start + 8, 4);
  return tag.length === 4 ? tag.toString("ascii") : undefined;
}

async function mp4(handle: FileHandle, size: number): Promise<ParseResult> {
  const moov = await findBox(handle, 0, size, "moov");
  if (!moov) return { kind: "error" };
  let sawAudioTrack = false;
  let sawVideoOrUnknownTrack = false;
  let offset = moov.start;
  let steps = 0;
  for (; steps < MAX_BOXES && offset < moov.end; steps++) {
    const box = await readBoxHeader(handle, offset, moov.end);
    if (!box) return { kind: "error" };
    offset = box.end;
    if (box.type !== "trak") continue;
    let rotated = false;
    const tkhd = await findBox(handle, box.start, box.end, "tkhd");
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
          if (width > 0 && height > 0) {
            return { kind: "dimensions", dimensions: rotated ? { width: height, height: width } : { width, height } };
          }
        }
      }
    }
    // Fallback to visual sample entry dimensions (avc1/hev1/vp09/av01) when tkhd omits track dimensions.
    const stsdDims = await mp4SampleEntryDimensions(handle, box.start, box.end);
    if (stsdDims) {
      return { kind: "dimensions", dimensions: rotated ? { width: stsdDims.height, height: stsdDims.width } : stsdDims };
    }
    const handler = await mp4TrackHandler(handle, box.start, box.end);
    if (handler === "soun") sawAudioTrack = true;
    else if (!handler || !MP4_NON_VIDEO_HANDLERS.has(handler)) sawVideoOrUnknownTrack = true;
  }
  // Negatively cache only when every moov child parsed cleanly to moov.end and positively confirmed audio-only tracks.
  return offset === moov.end && sawAudioTrack && !sawVideoOrUnknownTrack ? { kind: "unsupported" } : { kind: "error" };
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
    const box = await readBoxHeader(handle, offset, end);
    if (!box) return undefined;
    if (box.type === type) return { start: box.start, end: box.end };
    offset = box.end;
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
