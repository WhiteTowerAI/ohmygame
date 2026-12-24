// Reading and writing PNG and JPEG pictures, on this computer and for free.
import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import { EngineError } from "../core/errors.ts";

export interface Picture {
  width: number;
  height: number;
  /** RGBA, 4 bytes a pixel. */
  data: Uint8Array;
}

export type PictureType = "png" | "jpg" | "webp";
export type ImageMime = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

/** The picture format of `bytes` from its magic bytes, or undefined when unrecognized. */
export function pictureType(bytes: Uint8Array): PictureType | undefined {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "webp";
  }
  return undefined;
}

/** Picture MIME type from its magic bytes (PNG, JPEG, WebP, or GIF), or undefined when unrecognized. */
export function imageMime(bytes: Uint8Array): ImageMime | undefined {
  const type = pictureType(bytes);
  if (type) return type === "jpg" ? "image/jpeg" : `image/${type}`;
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  return undefined;
}

const IMAGE_EXTENSIONS: Record<ImageMime, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

/** Canonical lowercase file extension (`.png`, `.jpg`, `.webp`, `.gif`) from `bytes`'s magic bytes. */
export const imageExtension = (bytes: Uint8Array): string | undefined => {
  const mime = imageMime(bytes);
  return mime ? IMAGE_EXTENSIONS[mime] : undefined;
};

/** The orientation tag (0x0112) in a TIFF IFD0 block, if present and valid (1..8). */
export function exifOrientation(tiff: Uint8Array): number | undefined {
  if (tiff.length < 8) return undefined;
  const little = tiff[0] === 0x49 && tiff[1] === 0x49; // "II"
  if (!little && !(tiff[0] === 0x4d && tiff[1] === 0x4d)) return undefined; // "MM"
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  if (view.getUint16(2, little) !== 42) return undefined;
  const directory = view.getUint32(4, little);
  if (directory < 8 || directory + 2 > tiff.length) return undefined;
  const count = view.getUint16(directory, little);
  for (let i = 0; i < count; i++) {
    const entry = directory + 2 + i * 12;
    if (entry + 12 > tiff.length) return undefined;
    if (view.getUint16(entry, little) === 0x0112) {
      if (view.getUint16(entry + 2, little) !== 3 || view.getUint32(entry + 4, little) !== 1) return undefined;
      const value = view.getUint16(entry + 8, little);
      return value >= 1 && value <= 8 ? value : undefined;
    }
  }
  return undefined;
}

const MAX_IMAGE_FILE_BYTES = 100 * 1024 * 1024;
const MAX_IMAGE_DIM = 16_384;
const MAX_IMAGE_PIXELS = 64_000_000;

function checkDimensions(width: number, height: number, name: string): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > MAX_IMAGE_DIM || height > MAX_IMAGE_DIM || width * height > MAX_IMAGE_PIXELS) {
    throw new EngineError("invalid_input", `${name} has unsupported dimensions (${width}×${height}).`);
  }
}

export async function readPicture(file: string): Promise<Picture> {
  const info = await stat(file).catch(() => {
    throw new EngineError("invalid_input", `No such file: ${file}`);
  });
  if (!info.isFile()) throw new EngineError("invalid_input", `${path.basename(file)} is not a file.`);
  if (info.size > MAX_IMAGE_FILE_BYTES) throw new EngineError("invalid_input", `${path.basename(file)} is larger than ${MAX_IMAGE_FILE_BYTES / 1024 ** 2} MB.`);
  const bytes = await readFile(file).catch(() => {
    throw new EngineError("invalid_input", `No such file: ${file}`);
  });
  return decodePicture(bytes, path.basename(file));
}

/** A PNG's or JPEG's pixels; `name` is what the error calls it. */
export function decodePicture(bytes: Buffer, name: string): Picture {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    if (bytes.length < 24 || bytes.subarray(12, 16).toString("ascii") !== "IHDR") {
      throw new EngineError("invalid_input", `${name} is a corrupt PNG picture.`);
    }
    checkDimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20), name);
    try {
      const png = PNG.sync.read(bytes);
      checkDimensions(png.width, png.height, name);
      return { width: png.width, height: png.height, data: new Uint8Array(png.data) };
    } catch (cause) {
      if (cause instanceof EngineError) throw cause;
      throw new EngineError("invalid_input", `${name} is a corrupt PNG picture.`);
    }
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    try {
      const decoded = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: MAX_IMAGE_PIXELS / 1_000_000, maxMemoryUsageInMB: 512 });
      checkDimensions(decoded.width, decoded.height, name);
      return { width: decoded.width, height: decoded.height, data: decoded.data };
    } catch (cause) {
      if (cause instanceof EngineError) throw cause;
      throw new EngineError("invalid_input", `${name} is a corrupt JPEG picture.`);
    }
  }
  throw new EngineError("invalid_input", `${name} is not a PNG or JPEG picture.`);
}

export function encodePng(picture: Picture): Buffer {
  const png = new PNG({ width: picture.width, height: picture.height });
  png.data = Buffer.from(picture.data);
  return PNG.sync.write(png);
}

export async function writePicture(file: string, picture: Picture): Promise<void> {
  await writeFile(file, encodePng(picture));
}

/** The middle `width`×`height` of the picture. */
export function cropMiddle(picture: Picture, width: number, height: number): Picture {
  const left = Math.floor((picture.width - width) / 2);
  const top = Math.floor((picture.height - height) / 2);
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) data.set(picture.data.subarray(((top + y) * picture.width + left) * 4, ((top + y) * picture.width + left + width) * 4), y * width * 4);
  return { width, height, data };
}
