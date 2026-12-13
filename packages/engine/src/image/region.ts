import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { EngineError } from "../core/errors.ts";
import type { Picture } from "./cutout.ts";

const MAX_POINTS = 16_000;
export const MAX_PIXELS = 16 * 1024 * 1024;

export const RegionSchema = Type.Object(
  {
    width: Type.Integer({ minimum: 1, maximum: MAX_PIXELS, description: "Original picture width in pixels" }),
    height: Type.Integer({ minimum: 1, maximum: MAX_PIXELS, description: "Original picture height in pixels" }),
    strokes: Type.Array(
      Type.Object({
        tool: Type.Union([Type.Literal("brush"), Type.Literal("erase"), Type.Literal("rect")], { description: "Add with brush or rect, subtract with erase" }),
        size: Type.Integer({ minimum: 1, maximum: 1024, description: "Brush diameter in pixels, ignored for rect (use 1)" }),
        points: Type.Array(Type.Integer({ minimum: 0 }), { minItems: 2, maxItems: MAX_POINTS * 2, description: "Pixel indices [x,y,...] from top left. For rect use [left,top,right,bottom], excluding right and bottom." }),
      }, { additionalProperties: false }),
      { minItems: 1, maxItems: 200, description: "Draw in order, up to 16,000 points in total" },
    ),
  },
  { additionalProperties: false, description: "A selection on the original picture, e.g. {\"width\":64,\"height\":64,\"strokes\":[{\"tool\":\"rect\",\"size\":1,\"points\":[8,8,24,24]}]}" },
);

/** The viewer draws round strokes centered on pixels. Keep 255 inside the selection and 0 everywhere else. */
export function regionMask(source: Picture, region: Static<typeof RegionSchema>): Uint8Array {
  if (!Value.Check(RegionSchema, region)) throw new EngineError("invalid_input", "Give a selection with picture dimensions and 1–200 strokes.");
  const { width, height, strokes } = region;
  if (width !== source.width || height !== source.height) throw new EngineError("invalid_input", `The ${width}×${height} selection doesn't match the ${source.width}×${source.height} picture.`);
  if (width * height > MAX_PIXELS) throw new EngineError("invalid_input", `A selection can cover a picture of at most ${MAX_PIXELS} pixels.`);
  if (source.data.length !== width * height * 4) throw new EngineError("invalid_input", "The picture's pixels don't match its dimensions.");

  const mask = new Uint8Array(width * height);
  // Count both pixels and scanlines. Repeated broad strokes and very tall, thin ones must both have a bound.
  let budget = 256 * 1024 * 1024;
  function span(y: number, left: number, right: number, value: number) {
    const start = Math.max(0, Math.ceil(left));
    const end = Math.min(width, Math.floor(right) + 1);
    budget -= 64 + Math.max(0, end - start);
    if (budget < 0) throw new EngineError("invalid_input", "This selection is too complex. Try fewer strokes or a smaller brush.");
    if (end > start) mask.fill(value, y * width + start, y * width + end);
  }

  let count = 0;
  for (const { tool, points, size } of strokes) {
    count += points.length / 2;
    if (count > MAX_POINTS || points.length % 2) throw new EngineError("invalid_input", "Give x,y pairs, at most 16,000 points in total.");
    if (tool === "rect") {
      const [left, top, right, bottom] = points as [number, number, number, number];
      if (points.length !== 4 || right <= left || bottom <= top || right > width || bottom > height) throw new EngineError("invalid_input", "Give a rectangle inside the picture as [left,top,right,bottom].");
      for (let y = top; y < bottom; y++) span(y, left, right - 1, 255);
      continue;
    }
    if (points.some((point, index) => point >= (index % 2 ? height : width))) throw new EngineError("invalid_input", "Brush points must be inside the picture.");
    const value = tool === "erase" ? 0 : 255;
    const radius = size / 2;
    // A click is one zero-length segment. Longer strokes join consecutive points with round-ended segments.
    for (let i = points.length === 2 ? 0 : 2; i < points.length; i += 2) {
      const from = Math.max(0, i - 2);
      const a = points[from + 1]! <= points[i + 1]! ? from : i;
      const b = a === from ? i : from;
      const x = points[a]!;
      const y = points[a + 1]!;
      const dx = points[b]! - x;
      const dy = points[b + 1]! - y;
      const length = Math.sqrt(dx * dx + dy * dy);
      const top = Math.max(0, Math.ceil(y - radius));
      const bottom = Math.min(height - 1, Math.floor(y + dy + radius));
      for (let row = top; row <= bottom; row++) {
        const offset = row - y;
        if (!dy) {
          const reach = Math.sqrt(radius * radius - offset * offset);
          span(row, Math.min(x, x + dx) - reach, Math.max(x, x + dx) + reach, value);
        } else {
          span(row, x + edge(offset, dx, dy, length, -radius), x + edge(offset, dx, dy, length, radius), value);
        }
      }
    }
  }
  if (!mask.includes(255)) throw new EngineError("invalid_input", "The selection is empty. Select part of the picture.");
  if (!mask.includes(0)) throw new EngineError("invalid_input", "Leave part of the picture outside the selection.");
  return mask;
}

/** The left (negative radius) or right edge of a segment at row y. The parallel side ends at its tangent points on the two end circles. */
function edge(y: number, dx: number, dy: number, length: number, radius: number): number {
  const along = y + (radius * dx) / length;
  if (along < 0) return Math.sign(radius) * Math.sqrt(radius * radius - y * y);
  if (along > dy) return dx + Math.sign(radius) * Math.sqrt(radius * radius - (y - dy) ** 2);
  return (y * dx + radius * length) / dy;
}
