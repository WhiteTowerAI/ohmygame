// Fill selected areas from the surrounding pixels. All layers keep the original size and origin.
import { EngineError } from "../core/errors.ts";
import { cutout, transparentEdges, type Picture } from "./cutout.ts";

/** Interpolate across each selected run, horizontally and vertically. Closer edges carry more weight.
 * Weight colors by alpha too, so hidden colors never leak into a translucent edge. */
export function eraseRegion(source: Picture, mask: Uint8Array): Picture {
  const { width, height } = source;
  if (mask.length !== width * height || !mask.some(Boolean)) throw new EngineError("invalid_input", "Select part of the picture first.");
  if (!mask.includes(0)) throw new EngineError("invalid_input", "Leave some pixels outside the selection to fill it from.");
  const data = Uint8Array.from(source.data);
  const weight = new Float32Array(mask.length);
  let gaps = false;
  const missing = (pixel: number) => mask[pixel] && (!gaps || !weight[pixel]);
  const fill = (start: number, stride: number, length: number) => {
    const end = start + length * stride;
    let next = start;
    while (next < end) {
      if (!missing(next)) {
        next += stride;
        continue;
      }
      const first = next;
      while (next < end && missing(next)) next += stride;
      if (first === start && next === end) return false;
      const left = (first === start ? next : first - stride) * 4;
      const right = next === end ? left : next * 4;
      for (let p = first; p < next; p += stride) {
        const a = first === start ? 0 : stride / (p - first + stride);
        const b = next === end ? 0 : stride / (next - p);
        const old = weight[p]!;
        const wa = a * data[left + 3]!;
        const wb = b * data[right + 3]!;
        const wc = old * data[p * 4 + 3]!;
        const alpha = wa + wb + wc;
        for (let c = 0; c < 3; c++)
          data[p * 4 + c] = alpha ? Math.round((wa * data[left + c]! + wb * data[right + c]! + wc * data[p * 4 + c]!) / alpha) : 0;
        data[p * 4 + 3] = Math.round(alpha / (a + b + old));
        weight[p] = a + b + old;
      }
    }
    return true;
  };
  let fullRows = false;
  for (let y = 0; y < height; y++) if (!fill(y * width, 1, width)) fullRows = true;
  for (let x = 0; x < width; x++) fill(x, width, height);
  // Where a fully selected row crosses a fully selected column, only the new neighbors can supply color.
  if (fullRows) {
    gaps = true;
    for (let y = 0; y < height; y++) fill(y * width, 1, width);
  }
  return { width, height, data };
}

// An isolated fleck shouldn't allocate a whole picture. Limit the total uncompressed output to 128 MiB too.
const MAX_SUBJECTS = 12;
const MAX_LAYER_PIXELS = 32 * 1024 * 1024;

/** One label per connected sprite, including diagonal joins. Small flecks stay on the background. */
function subjects({ width, height, data }: Picture, limit: number): { labels: Uint8Array; count: number } {
  const labels = new Uint8Array(width * height);
  const queue = new Uint32Array(labels.length);
  const minimum = Math.min(64, Math.ceil(labels.length / 8192));
  let count = 0;
  for (let i = 0; i < labels.length; i++) if (data[i * 4 + 3]) labels[i] = 255;
  for (let i = 0; i < labels.length; i++) {
    if (labels[i] !== 255) continue;
    let tail = 1;
    queue[0] = i;
    labels[i] = count + 1;
    for (let head = 0; head < tail; head++) {
      const pixel = queue[head]!;
      const x = pixel % width;
      const y = Math.floor(pixel / width);
      for (let row = Math.max(0, y - 1); row <= Math.min(height - 1, y + 1); row++)
        for (let column = Math.max(0, x - 1); column <= Math.min(width - 1, x + 1); column++) {
          const near = row * width + column;
          if (labels[near] !== 255) continue;
          queue[tail++] = near;
          labels[near] = count + 1;
        }
    }
    if (tail < minimum) {
      for (let j = 0; j < tail; j++) labels[queue[j]!] = 0;
    } else if (++count > limit) {
      throw new EngineError("conflict", `More than ${limit} separate objects at this size. Draw a selection around what to keep together.`);
    }
  }
  if (!count) throw new EngineError("conflict", "No separate objects found. Draw a selection around the object to separate.");
  return { labels, count };
}

/** A painted selection makes one foreground. Otherwise find the sprites on a transparent or flat background. */
export function splitLayers(source: Picture, mask?: Uint8Array): Picture[] {
  const { width, height } = source;
  const limit = Math.min(MAX_SUBJECTS, Math.floor(MAX_LAYER_PIXELS / (width * height)) - 1);
  if (limit < 1) throw new EngineError("invalid_input", "This picture is too large to split. Crop it to 16 megapixels or less first.");
  let foreground = source;
  let backgroundColor: string | undefined;
  if (mask && !mask.some((selected, i) => selected && source.data[i * 4 + 3])) throw new EngineError("invalid_input", "Select a visible part of the picture to separate.");
  if (!mask && !transparentEdges(source)) {
    try {
      // Keep low-contrast outlines connected. A looser key can split one sprite into multiple pieces.
      const separated = cutout(source, { tolerance: 16 });
      foreground = separated.picture;
      backgroundColor = separated.background;
    } catch (cause) {
      if (!(cause instanceof EngineError) || cause.code !== "conflict") throw cause;
      throw new EngineError("conflict", "Automatic splitting needs a transparent or single-color background. Draw a selection around the object instead.");
    }
  }
  const { labels, count } = mask ? { labels: mask.map((value) => (value ? 1 : 0)), count: 1 } : subjects(foreground, limit);
  // The border already tells us the backdrop in automatic mode. Interpolating from antialiased
  // outlines instead would smear foreground colors across the empty space.
  const color = backgroundColor ? Buffer.from(backgroundColor.slice(1) + "ff", "hex") : 0;
  const background = mask ? eraseRegion(source, mask) : { width, height, data: Buffer.alloc(source.data.length, color) };
  const layers = Array.from({ length: count }, () => ({ width, height, data: new Uint8Array(source.data.length) }));
  for (let pixel = 0; pixel < labels.length; pixel++) {
    const label = labels[pixel]!;
    if (!label) {
      // Preserve tiny details such as detached stars without allocating a full-size layer for each.
      if (!mask && foreground.data[pixel * 4 + 3]) background.data.set(source.data.subarray(pixel * 4, pixel * 4 + 4), pixel * 4);
      continue;
    }
    const data = layers[label - 1]!.data;
    for (let c = 0; c < 4; c++) data[pixel * 4 + c] = foreground.data[pixel * 4 + c]!;
  }
  return [...layers, background];
}
