// Cropping a picture, and cutting it into a grid (a sprite sheet into its frames), on this computer and for free.
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { EngineError } from "../core/errors.ts";
import { writePicture, type Picture } from "./picture.ts";

/** At most this many pieces from one grid: as many files as the canvas puts on a board at once. */
export const MAX_PIECES = 50;

export interface Area {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The part of `picture` in `area`, which must be inside it. */
export function cropPicture(picture: Picture, area: Area): Picture {
  const { left, top, width, height } = area;
  if (width < 1 || height < 1 || left < 0 || top < 0 || left + width > picture.width || top + height > picture.height)
    throw new EngineError("invalid_input", `The area ${width}×${height} at ${left},${top} isn't inside the ${picture.width}×${picture.height} picture.`);
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) data.set(picture.data.subarray(((top + y) * picture.width + left) * 4, ((top + y) * picture.width + left + width) * 4), y * width * 4);
  return { width, height, data };
}

/** The picture cut into `columns`×`rows` pieces, left to right, then top to bottom; leftover pixels go to the last column and row. */
export function gridPieces(picture: Picture, columns: number, rows: number): Picture[] {
  if (columns * rows > MAX_PIECES) throw new EngineError("invalid_input", `${columns}×${rows} is ${columns * rows} pieces; at most ${MAX_PIECES}.`);
  const width = Math.floor(picture.width / columns);
  const height = Math.floor(picture.height / rows);
  if (width < 1 || height < 1) throw new EngineError("invalid_input", `The ${picture.width}×${picture.height} picture is too small for ${columns}×${rows} pieces.`);
  const pieces: Picture[] = [];
  for (let row = 0; row < rows; row++)
    for (let column = 0; column < columns; column++)
      pieces.push(cropPicture(picture, { left: column * width, top: row * height, width: column === columns - 1 ? picture.width - column * width : width, height: row === rows - 1 ? picture.height - row * height : height }));
  return pieces;
}

/** `file`, or with a number added before its extension when that is taken (as `omg file new --free`). */
export function freeName(file: string, taken: ReadonlySet<string> = new Set()): string {
  const extension = path.extname(file);
  const stem = file.slice(0, file.length - extension.length);
  let name = file;
  for (let number = 2; existsSync(name) || taken.has(name); number++) name = `${stem} ${number}${extension}`;
  return name;
}

/** Writes the pictures as PNGs at the names given; the folders they go in are made. */
export async function writePictures(files: { file: string; picture: Picture }[]): Promise<void> {
  for (const { file, picture } of files) {
    await mkdir(path.dirname(file), { recursive: true });
    await writePicture(file, picture);
  }
}

