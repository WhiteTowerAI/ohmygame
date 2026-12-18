// Strips camera and editor metadata (EXIF, GPS, XMP, IPTC, comments, text chunks) from
// images packed for public sharing without touching the project's original files.
// Pure byte-level parsing for JPEG, PNG and WebP; malformed or unsupported inputs return untouched.
import { exifOrientation } from "../image/picture.ts";

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_DROP = new Set(["eXIf", "tEXt", "zTXt", "iTXt", "tIME"]);

const ascii = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));

const JFIF_PREFIX = ascii("JFIF\0");
const JFXX_PREFIX = ascii("JFXX\0");
const EXIF_PREFIX = ascii("Exif\0\0");
const ICC_PREFIX = ascii("ICC_PROFILE\0");
const ADOBE_PREFIX = ascii("Adobe");

const WEBP_FLAG_EXIF = 0x08;
const WEBP_FLAG_XMP = 0x04;
const WEBP_METADATA_FLAGS = WEBP_FLAG_EXIF | WEBP_FLAG_XMP;

function startsWith(data: Uint8Array, prefix: Uint8Array, offset = 0): boolean {
  if (offset + prefix.length > data.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (data[offset + i] !== prefix[i]) return false;
  }
  return true;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function fourcc(data: Uint8Array, offset: number): string {
  return String.fromCharCode(data[offset]!, data[offset + 1]!, data[offset + 2]!, data[offset + 3]!);
}

/** Minimal APP1 EXIF segment carrying only an orientation value (2..8) so rotated photos stay upright. */
function orientationSegment(orientation: number): Uint8Array {
  const segment = new Uint8Array(36);
  const view = new DataView(segment.buffer);
  view.setUint16(0, 0xffe1, false);
  view.setUint16(2, 34, false);
  segment.set(EXIF_PREFIX, 4);
  segment[10] = 0x4d; // "M"
  segment[11] = 0x4d; // "M"
  view.setUint16(12, 42, false);
  view.setUint32(14, 8, false); // IFD0 immediately follows the TIFF header.
  view.setUint16(18, 1, false); // 1 directory entry
  view.setUint16(20, 0x0112, false); // Orientation
  view.setUint16(22, 3, false); // SHORT
  view.setUint32(24, 1, false); // count = 1
  view.setUint16(28, orientation, false);
  return segment; // Trailing 4 zero bytes terminate IFD0.
}

function stripJpeg(data: Uint8Array): Uint8Array {
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return data;
  const parts: Uint8Array[] = [data.subarray(0, 2)];
  let removed = false;
  let orientation = 1;
  let reachedEnd = false;

  for (let offset = 2; offset < data.length; ) {
    if (data[offset] !== 0xff) return data;
    // Skip any 0xFF fill bytes preceding a marker.
    while (offset + 1 < data.length && data[offset + 1] === 0xff) offset++;
    if (offset + 1 >= data.length) return data;
    const marker = data[offset + 1]!;
    if (marker === 0x00 || marker === 0xd8) return data;

    if (marker === 0xd9) {
      parts.push(data.subarray(offset));
      reachedEnd = true;
      break;
    }

    // Standalone markers without a length field (TEM, RST0..RST7).
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      parts.push(data.subarray(offset, offset + 2));
      offset += 2;
      continue;
    }

    if (offset + 4 > data.length) return data;
    const length = (data[offset + 2]! << 8) | data[offset + 3]!;
    if (length < 2 || offset + 2 + length > data.length) return data;

    // SOS: keep scan header, entropy-coded image stream, and everything through EOI verbatim.
    if (marker === 0xda) {
      parts.push(data.subarray(offset));
      reachedEnd = true;
      break;
    }

    const end = offset + 2 + length;
    const segment = data.subarray(offset, end);
    const payload = data.subarray(offset + 4, end);

    const isApp = marker >= 0xe0 && marker <= 0xef;
    const keepApp =
      (marker === 0xe0 && (startsWith(payload, JFIF_PREFIX) || startsWith(payload, JFXX_PREFIX))) ||
      (marker === 0xe2 && startsWith(payload, ICC_PREFIX)) ||
      (marker === 0xee && payload.length === 12 && startsWith(payload, ADOBE_PREFIX));

    if ((isApp && !keepApp) || marker === 0xfe) {
      if (marker === 0xe1 && startsWith(payload, EXIF_PREFIX)) {
        orientation = exifOrientation(payload.subarray(6)) ?? orientation;
      }
      removed = true;
    } else {
      parts.push(segment);
    }
    offset = end;
  }

  if (!reachedEnd || !removed) return data;
  if (orientation >= 2 && orientation <= 8) {
    const insertAt = parts.length > 1 && parts[1]![1] === 0xe0 ? 2 : 1;
    parts.splice(insertAt, 0, orientationSegment(orientation));
  }
  return concatBytes(parts);
}

function stripPng(data: Uint8Array): Uint8Array {
  if (!startsWith(data, PNG_SIGNATURE)) return data;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const parts: Uint8Array[] = [data.subarray(0, 8)];
  let removed = false;
  let sawIhdr = false;
  let sawIend = false;

  for (let offset = 8; offset < data.length; ) {
    if (offset + 12 > data.length) return data;
    const length = view.getUint32(offset, false);
    if (length > 0x7fffffff || length > data.length - offset - 12) return data;
    const type = fourcc(data, offset + 4);
    if (!/^[A-Za-z]{4}$/.test(type)) return data;
    if (offset === 8) {
      if (type !== "IHDR") return data;
      sawIhdr = true;
    }
    const end = offset + 12 + length;
    if (PNG_DROP.has(type)) {
      removed = true;
    } else {
      parts.push(data.subarray(offset, end));
    }
    offset = end;
    if (type === "IEND") {
      sawIend = true;
      if (offset !== data.length) return data;
      break;
    }
  }

  if (!sawIhdr || !sawIend || !removed) return data;
  return concatBytes(parts);
}

function stripWebp(data: Uint8Array): Uint8Array {
  if (data.length < 12) return data;
  if (fourcc(data, 0) !== "RIFF" || fourcc(data, 8) !== "WEBP") return data;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const riffSize = view.getUint32(4, true);
  if (riffSize < 4 || riffSize !== data.length - 8) return data;
  // Simple WebP (VP8 / VP8L) cannot carry EXIF or XMP chunks; only extended VP8X can.
  if (data.length < 30 || fourcc(data, 12) !== "VP8X") return data;
  if (view.getUint32(16, true) !== 10) return data;

  const oldFlags = data[20]!;
  const newFlags = oldFlags & ~WEBP_METADATA_FLAGS;
  const kept: Uint8Array[] = [];
  let removed = false;

  for (let offset = 30; offset < data.length; ) {
    if (offset + 8 > data.length) return data;
    const type = fourcc(data, offset);
    const size = view.getUint32(offset + 4, true);
    const remaining = data.length - offset - 8;
    if (size > remaining) return data;
    const padded = size + (size & 1);
    if (padded > remaining) return data;
    const end = offset + 8 + padded;
    if (type === "EXIF" || type === "XMP ") {
      removed = true;
    } else {
      kept.push(data.subarray(offset, end));
    }
    offset = end;
  }

  if (!removed && newFlags === oldFlags) return data;

  let bodyBytes = 4 + 18; // "WEBP" + 18-byte VP8X chunk
  for (const chunk of kept) bodyBytes += chunk.length;
  const out = new Uint8Array(8 + bodyBytes);
  const outView = new DataView(out.buffer);
  out.set(data.subarray(0, 30), 0);
  outView.setUint32(4, bodyBytes, true);
  out[20] = newFlags;
  let cursor = 30;
  for (const chunk of kept) {
    out.set(chunk, cursor);
    cursor += chunk.length;
  }
  return out;
}

/**
 * Strips metadata (EXIF/GPS/XMP/IPTC/comments/text chunks) from JPEG, PNG, and WebP bytes
 * without mutating `data`. Unsupported or malformed inputs are returned unchanged.
 */
export function stripImageMetadata(data: Uint8Array, ext: string): Uint8Array {
  const normalized = ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
  if (normalized === ".jpg" || normalized === ".jpeg") return stripJpeg(data);
  if (normalized === ".png") return stripPng(data);
  if (normalized === ".webp") return stripWebp(data);
  return data;
}
