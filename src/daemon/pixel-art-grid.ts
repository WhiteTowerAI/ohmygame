import { perfectPixel, type RgbaImage } from "./perfect-pixel.js";

/**
 * The pixel art fixer's work after decoding, as plain loops over RGBA bytes:
 * it runs on a worker thread (`pixel-art-thread.ts`), so it has no imports
 * that load native modules. Decoding, enlarging very small images, and
 * encoding stay with sharp in `pixel-art-fixer.ts`.
 */

const WORKING_MAX_SIDE = 1024;
const ALPHA_THRESHOLD = 128;
/**
 * Colours closer than this (RGB distance) are one colour drawn with noise or
 * compression error. Generated images give hundreds or thousands of such
 * near-identical colours, which look flat but are not. At 24 a generated
 * character keeps its hair shading, eye colours, and highlights; at 32 hair
 * and eye tones begin to merge.
 */
const MERGE_DISTANCE = 24;

export interface PixelImage {
  data: Uint8Array;
  width: number;
  height: number;
}

/**
 * The image's logical pixels with alpha made fully transparent or opaque and
 * near-identical colours merged, or undefined when no pixel grid is found.
 * Images longer than 1024 pixels are first reduced to 1024 by sampling the
 * four nearest pixels, as a browser canvas does in the perfect-pixel web demo;
 * the detected grid is sensitive to this filtering. Fully transparent pixels
 * become black, as a canvas stores them. `image.data` may be changed.
 */
export function fixPixelGrid(image: PixelImage): PixelImage | undefined {
  let working = image;
  if (Math.max(working.width, working.height) > WORKING_MAX_SIDE) {
    const factor = WORKING_MAX_SIDE / Math.max(working.width, working.height);
    working = bilinear(working, Math.round(working.width * factor), Math.round(working.height * factor));
  }
  const data = working.data;
  for (let at = 0; at < data.length; at += 4)
    if (data[at + 3] === 0) data[at] = data[at + 1] = data[at + 2] = 0;
  const result: RgbaImage | undefined = perfectPixel(working);
  if (!result) return undefined;
  thresholdAlpha(result.data);
  mergeNearColours(result.data);
  return { data: result.data, width: result.width, height: result.height };
}

function bilinear(
  source: PixelImage,
  width: number,
  height: number,
): PixelImage {
  const data = new Uint8Array(width * height * 4);
  const pixels = source.data;
  const scaleX = source.width / width;
  const scaleY = source.height / height;
  // Each column's two source columns and weight are the same on every row.
  const lefts = new Int32Array(width);
  const rights = new Int32Array(width);
  const weightsX = new Float64Array(width);
  for (let x = 0; x < width; x++) {
    const sourceX = Math.min(source.width - 1, Math.max(0, (x + 0.5) * scaleX - 0.5));
    const left = Math.floor(sourceX);
    lefts[x] = left * 4;
    rights[x] = Math.min(source.width - 1, left + 1) * 4;
    weightsX[x] = sourceX - left;
  }
  let at = 0;
  for (let y = 0; y < height; y++) {
    const sourceY = Math.min(source.height - 1, Math.max(0, (y + 0.5) * scaleY - 0.5));
    const top = Math.floor(sourceY);
    const bottom = Math.min(source.height - 1, top + 1);
    const weightY = sourceY - top;
    const topRow = top * source.width * 4;
    const bottomRow = bottom * source.width * 4;
    for (let x = 0; x < width; x++) {
      const weightX = weightsX[x]!;
      const left = lefts[x]!;
      const right = rights[x]!;
      for (let channel = 0; channel < 4; channel++)
        data[at++] = Math.round(
          pixels[topRow + left + channel]! * (1 - weightX) * (1 - weightY) +
          pixels[topRow + right + channel]! * weightX * (1 - weightY) +
          pixels[bottomRow + left + channel]! * (1 - weightX) * weightY +
          pixels[bottomRow + right + channel]! * weightX * weightY,
        );
    }
  }
  return { data, width, height };
}

/**
 * Merge near-identical colours. Colours are visited from most to least common;
 * each joins the first kept colour within MERGE_DISTANCE, or is kept itself. A
 * region therefore takes its most common real colour, and distinct colours
 * such as highlights stay.
 */
function mergeNearColours(data: Uint8Array): void {
  const counts = new Map<number, number>();
  for (let at = 0; at < data.length; at += 4) {
    if (!data[at + 3]) continue;
    const key = (data[at]! << 16) | (data[at + 1]! << 8) | data[at + 2]!;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const kept: number[] = [];
  const target = new Map<number, number>();
  for (const [key] of [...counts].sort((a, b) => b[1] - a[1] || a[0] - b[0])) {
    const match = kept.find((candidate) =>
      ((candidate >> 16) - (key >> 16)) ** 2 +
      (((candidate >> 8) & 0xff) - ((key >> 8) & 0xff)) ** 2 +
      ((candidate & 0xff) - (key & 0xff)) ** 2 <= MERGE_DISTANCE ** 2);
    if (match === undefined) kept.push(key);
    target.set(key, match ?? key);
  }
  for (let at = 0; at < data.length; at += 4) {
    if (!data[at + 3]) continue;
    const colour = target.get((data[at]! << 16) | (data[at + 1]! << 8) | data[at + 2]!)!;
    data[at] = colour >> 16;
    data[at + 1] = (colour >> 8) & 0xff;
    data[at + 2] = colour & 0xff;
  }
}

/** Remove semi-transparent edge colours. */
function thresholdAlpha(data: Uint8Array): void {
  for (let at = 0; at < data.length; at += 4) {
    if (data[at + 3]! < ALPHA_THRESHOLD) {
      data[at] = 0;
      data[at + 1] = 0;
      data[at + 2] = 0;
      data[at + 3] = 0;
    } else data[at + 3] = 255;
  }
}
