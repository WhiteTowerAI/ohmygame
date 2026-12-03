import sharp from "sharp";
import type {
  PixelArtCheckBatch,
  PixelArtCheckExpectations,
  PixelArtCheckReport,
} from "../shared/pixel-art-check.js";
import type { PixelImage } from "./pixel-art-grid.js";
import { measurePixelArtInWorker, movable } from "./pixel-art-thread.js";

/**
 * Measures pixel art against rules that can be counted: logical size after a
 * uniform nearest-neighbour enlargement, semi-transparent pixels, colours,
 * lone pixels, outline coverage, feet row, and horizontal centre. Settings in
 * the request (size, colours, feet row, outline colour) turn the matching
 * measurements into pass/fail rules. The measurements run on a worker thread
 * (`pixel-art-measure.ts`), so large images do not hold up the daemon.
 */

const MAX_INPUT_PIXELS = 4_000_000;

export class PixelArtCheckError extends Error {
  constructor(
    message: string,
    readonly statusCode: number = 422,
  ) {
    super(message);
  }
}

async function decode(bytes: Buffer): Promise<PixelImage> {
  const { data, info } = await sharp(bytes, {
    animated: false,
    limitInputPixels: MAX_INPUT_PIXELS,
  })
    .autoOrient()
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.width * info.height > MAX_INPUT_PIXELS)
    throw new PixelArtCheckError("Pixel art check supports images up to 4 megapixels", 413);
  return { data, width: info.width, height: info.height };
}

/** Measures one image against the pixel-art rules and any expected settings. */
export async function checkPixelArt(
  bytes: Buffer,
  expected: PixelArtCheckExpectations = {},
): Promise<PixelArtCheckReport> {
  return (await checkPixelArtImages([bytes], expected)).reports[0]!;
}

/** Checks images that belong together, such as views or frames of one subject. */
export async function checkPixelArtImages(
  images: readonly Buffer[],
  expected: PixelArtCheckExpectations = {},
): Promise<PixelArtCheckBatch> {
  const decoded: PixelImage[] = [];
  for (const bytes of images) decoded.push(movable(await decode(bytes)));
  return measurePixelArtInWorker(decoded, expected);
}
