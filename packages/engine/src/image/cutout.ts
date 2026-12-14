// Takes a flat background off a picture, on this computer and for free.
// Models draw sprites on a plain color when asked, but don't give them alpha:
// in H1 every agent keyed the color out by hand.
//
// The background is the color most of the border has. It is removed where it
// touches the edge (flood fill), so the same color inside the sprite stays,
// unless `all` says otherwise. Kept pixels next to removed ones are edge
// pixels: each gets alpha from how far it is from the background compared with
// the solid sprite color beside it, and the background's tint taken out.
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

export interface CutoutOptions {
  /** How far (0–255, per channel) a color may be from the background and still be removed. */
  tolerance?: number;
  /** Also remove background-colored areas the edge doesn't reach, such as holes. */
  all?: boolean;
  /** Crop to what is left. */
  trim?: boolean;
  /** Scale down (never up) so the longer side is at most this many pixels. */
  maxSize?: number;
}

export interface CutoutResult {
  picture: Picture;
  /** The background color removed, as #rrggbb. */
  background: string;
  /** Share of pixels made fully transparent, 0–1. */
  removed: number;
  /** The edges were already transparent and only the crop was asked for (`trim`). */
  trimmedOnly?: boolean;
}

const DEFAULT_TOLERANCE = 40;

export function cutout(source: Picture, options: CutoutOptions = {}): CutoutResult {
  const { width, height } = source;
  const data = Uint8Array.from(source.data);
  const tolerance = options.tolerance ?? DEFAULT_TOLERANCE;
  // A sprite already cut out: cropping is all that is left to do.
  if (options.trim && transparentEdges(source)) return { picture: shrink(trim(source), options.maxSize), background: "", removed: 0, trimmedOnly: true };
  const background = borderColor(source);
  const distance = (index: number) =>
    Math.max(Math.abs(data[index]! - background[0]), Math.abs(data[index + 1]! - background[1]), Math.abs(data[index + 2]! - background[2]));

  // 0 = kept, 1 = background (removed).
  const state = new Uint8Array(width * height);
  const queue = new Int32Array(width * height);
  let head = 0;
  let tail = 0;
  const visit = (pixel: number) => {
    if (state[pixel]) return;
    if (distance(pixel * 4) <= tolerance) {
      state[pixel] = 1;
      queue[tail++] = pixel;
    }
  };
  if (options.all) {
    for (let pixel = 0; pixel < width * height; pixel++) visit(pixel);
  } else {
    for (let x = 0; x < width; x++) {
      visit(x);
      visit((height - 1) * width + x);
    }
    for (let y = 0; y < height; y++) {
      visit(y * width);
      visit(y * width + width - 1);
    }
  }
  while (head < tail) {
    const pixel = queue[head++]!;
    const x = pixel % width;
    if (x > 0) visit(pixel - 1);
    if (x < width - 1) visit(pixel + 1);
    if (pixel >= width) visit(pixel - width);
    if (pixel < width * (height - 1)) visit(pixel + width);
  }

  // Edges first, from the original colors, then clear the background.
  const edges: [number, number][] = [];
  for (let pixel = 0; pixel < width * height; pixel++) {
    if (state[pixel] || !touchesRemoved(state, pixel, width, height)) continue;
    const solid = solidNear(state, pixel, width, height, distance);
    const alpha = solid > 0 ? Math.min(1, distance(pixel * 4) / solid) : 1;
    if (alpha < 0.95) edges.push([pixel, alpha]);
  }
  for (const [pixel, alpha] of edges) {
    const index = pixel * 4;
    for (let channel = 0; channel < 3; channel++) {
      const unmixed = (data[index + channel]! - (1 - alpha) * background[channel]!) / alpha;
      data[index + channel] = Math.max(0, Math.min(255, Math.round(unmixed)));
    }
    data[index + 3] = Math.round(data[index + 3]! * alpha);
  }
  let removed = 0;
  for (let pixel = 0; pixel < width * height; pixel++)
    if (state[pixel] === 1) {
      data[pixel * 4 + 3] = 0;
      removed++;
    }
  let picture: Picture = { width, height, data };
  if (options.trim) picture = trim(picture);
  picture = shrink(picture, options.maxSize);
  return { picture, background: `#${background.map((value) => value.toString(16).padStart(2, "0")).join("")}`, removed: removed / (width * height) };
}

/** The most common color along the border, averaged within its bucket. Refuses a border with no main color. */
/** Whether most of the picture's edge is fully transparent. */
function transparentEdges({ width, height, data }: Picture): boolean {
  let clear = 0;
  let all = 0;
  for (let x = 0; x < width; x++)
    for (const y of [0, height - 1]) {
      all++;
      if (data[(y * width + x) * 4 + 3] === 0) clear++;
    }
  for (let y = 0; y < height; y++)
    for (const x of [0, width - 1]) {
      all++;
      if (data[(y * width + x) * 4 + 3] === 0) clear++;
    }
  return clear > all / 2;
}

function borderColor({ width, height, data }: Picture): [number, number, number] {
  const buckets = new Map<number, { count: number; sum: [number, number, number] }>();
  let total = 0;
  const add = (pixel: number) => {
    const index = pixel * 4;
    if (data[index + 3]! < 128) return;
    const [r, g, b] = [data[index]!, data[index + 1]!, data[index + 2]!];
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    const bucket = buckets.get(key) ?? { count: 0, sum: [0, 0, 0] };
    bucket.count++;
    bucket.sum[0] += r;
    bucket.sum[1] += g;
    bucket.sum[2] += b;
    buckets.set(key, bucket);
    total++;
  };
  for (let x = 0; x < width; x++) {
    add(x);
    add((height - 1) * width + x);
  }
  for (let y = 1; y < height - 1; y++) {
    add(y * width);
    add(y * width + width - 1);
  }
  const best = [...buckets.values()].sort((a, b) => b.count - a.count)[0];
  if (!best) throw new EngineError("conflict", "The picture's edges are already transparent; there is no background to remove. --trim crops it to the sprite.");
  if (best.count / total < 0.5)
    throw new EngineError("conflict", "The picture's edges are not one color, so there is no flat background to remove. Draw it on a plain color.");
  return best.sum.map((value) => Math.round(value / best.count)) as [number, number, number];
}

function touchesRemoved(state: Uint8Array, pixel: number, width: number, height: number): boolean {
  const x = pixel % width;
  const y = Math.floor(pixel / width);
  for (let dy = -1; dy <= 1; dy++)
    for (let dx = -1; dx <= 1; dx++) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx >= 0 && nx < width && ny >= 0 && ny < height && state[ny * width + nx] === 1) return true;
    }
  return false;
}

/** How far from the background the sprite's solid color near `pixel` is: the farthest kept pixel within 2. */
function solidNear(state: Uint8Array, pixel: number, width: number, height: number, distance: (index: number) => number): number {
  const x = pixel % width;
  const y = Math.floor(pixel / width);
  let best = 0;
  for (let dy = -2; dy <= 2; dy++)
    for (let dx = -2; dx <= 2; dx++) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx >= 0 && nx < width && ny >= 0 && ny < height && !state[ny * width + nx]) best = Math.max(best, distance((ny * width + nx) * 4));
    }
  return best;
}

/** Scales down so the longer side is at most `size`: each new pixel averages the ones it covers, weighted by alpha. */
export function shrink(picture: Picture, size: number | undefined): Picture {
  const { width, height, data } = picture;
  if (!size || Math.max(width, height) <= size) return picture;
  const scale = size / Math.max(width, height);
  const [w, h] = [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))];
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const [x0, x1] = [Math.floor((x * width) / w), Math.max(Math.floor((x * width) / w) + 1, Math.floor(((x + 1) * width) / w))];
      const [y0, y1] = [Math.floor((y * height) / h), Math.max(Math.floor((y * height) / h) + 1, Math.floor(((y + 1) * height) / h))];
      let [r, g, b, a, count] = [0, 0, 0, 0, 0];
      for (let sy = y0; sy < y1; sy++)
        for (let sx = x0; sx < x1; sx++) {
          const at = (sy * width + sx) * 4;
          const alpha = data[at + 3]!;
          r += data[at]! * alpha;
          g += data[at + 1]! * alpha;
          b += data[at + 2]! * alpha;
          a += alpha;
          count++;
        }
      const at = (y * w + x) * 4;
      if (a) [out[at], out[at + 1], out[at + 2]] = [Math.round(r / a), Math.round(g / a), Math.round(b / a)];
      out[at + 3] = Math.round(a / count);
    }
  return { width: w, height: h, data: out };
}

function trim({ width, height, data }: Picture): Picture {
  let [left, top, right, bottom] = [width, height, -1, -1];
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      if (data[(y * width + x) * 4 + 3]! > 0) {
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
  if (right < 0) return { width, height, data };
  const out = new Uint8Array((right - left + 1) * (bottom - top + 1) * 4);
  for (let y = top; y <= bottom; y++) out.set(data.subarray((y * width + left) * 4, (y * width + right + 1) * 4), (y - top) * (right - left + 1) * 4);
  return { width: right - left + 1, height: bottom - top + 1, data: out };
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
