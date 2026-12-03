import sharp from "sharp";
import type { PixelImage } from "./pixel-art-grid.js";
import { fixPixelGridInWorker, movable } from "./pixel-art-thread.js";

/**
 * Turns generated pixel-style art into a clean, grid-aligned PNG with the
 * perfect-pixel method: the image's own (often uneven) pixel grid is found
 * and each cell becomes one pixel. Like the perfect-pixel web demo, very
 * small images are enlarged and large ones reduced to 1024 pixels before the
 * grid is measured. Alpha becomes fully transparent or opaque, colours that
 * differ only by noise are merged, and the result is enlarged with
 * nearest-neighbour scaling back to about the source size. The grid is
 * measured and rebuilt on a worker thread (`pixel-art-grid.ts`), so a large
 * image does not hold up the daemon.
 */

const MAX_INPUT_PIXELS = 4_000_000;
const SMALL_SIDE = 64;
const SMALL_TARGET = 256;

export class PixelArtFixerError extends Error {
  constructor(
    message: string,
    readonly statusCode: number = 422,
  ) {
    super(message);
  }
}

export interface PixelArtFixResult {
  bytes: Buffer;
  mediaType: "image/png";
  width: number;
  height: number;
}

export async function fixPixelArt(bytes: Buffer): Promise<PixelArtFixResult> {
  const source = await sharp(bytes, {
    animated: false,
    limitInputPixels: MAX_INPUT_PIXELS,
  })
    .autoOrient()
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (source.info.width * source.info.height > MAX_INPUT_PIXELS)
    throw new PixelArtFixerError(
      "Pixel art fixer supports images up to 4 megapixels",
      413,
    );

  const result = await fixPixelGridInWorker(movable(await enlargeSmall(source.data, source.info.width, source.info.height)));
  if (!result)
    throw new PixelArtFixerError(
      "No pixel grid was found in this image. Fix pixel art works on images drawn as pixel art.",
    );
  const scale = Math.max(1, Math.round(source.info.width / result.width));
  const png = await sharp(result.data, {
    raw: { width: result.width, height: result.height, channels: 4 },
  })
    .resize({
      width: result.width * scale,
      height: result.height * scale,
      kernel: "nearest",
      fit: "fill",
    })
    .png()
    .toBuffer();
  return {
    bytes: png,
    mediaType: "image/png",
    width: result.width * scale,
    height: result.height * scale,
  };
}

/**
 * Like the perfect-pixel web demo, images with a short side under 64 pixels
 * are enlarged by a whole number before the grid is measured.
 */
async function enlargeSmall(data: Buffer, width: number, height: number): Promise<PixelImage> {
  if (Math.min(width, height) >= SMALL_SIDE) return { data, width, height };
  const factor = Math.ceil((SMALL_TARGET + 1) / Math.min(width, height));
  return {
    data: await sharp(data, { raw: { width, height, channels: 4 } })
      .resize({ width: width * factor, height: height * factor, fit: "fill", kernel: "nearest" })
      .raw()
      .toBuffer(),
    width: width * factor,
    height: height * factor,
  };
}
