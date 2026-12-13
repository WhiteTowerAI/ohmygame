// Image tools that run on this computer (packages/engine/src/image/).
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import jpeg from "../packages/engine/node_modules/jpeg-js/index.js";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { EngineClient } from "../packages/client/src/index.ts";
import { applyRepaint } from "../packages/engine/src/image/repaint.ts";
import { regionMask } from "../packages/engine/src/image/region.ts";
import { eraseRegion, splitLayers } from "../packages/engine/src/image/layers.ts";
import { cutout, imageModule, readPicture, startEngine, writePicture, type Picture, type RunningEngine } from "../packages/engine/src/index.ts";

const MAGENTA = [255, 0, 255];
const BLUE = [30, 60, 220];

/** 40×30 on magenta: a blue disc at (10,15) with a soft edge, and a blue ring around a magenta hole at (30,15). */
function scene(): Picture {
  const width = 40;
  const height = 30;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const disc = Math.hypot(x - 10, y - 15);
      const ring = Math.hypot(x - 30, y - 15);
      // How much of the pixel is blue: the disc's edge is a half-covered pixel at radius 7.
      const cover = disc <= 6.5 ? 1 : disc <= 7.5 ? 0.5 : ring <= 7 && ring >= 3 ? 1 : 0;
      const color = MAGENTA.map((value, channel) => Math.round(value * (1 - cover) + BLUE[channel]! * cover));
      data.set([...color, 255], (y * width + x) * 4);
    }
  return { width, height, data };
}

const at = (picture: Picture, x: number, y: number) => [...picture.data.subarray((y * picture.width + x) * 4, (y * picture.width + x) * 4 + 4)];

describe("cutout", () => {
  test("removes the background from the edges, keeps enclosed holes, softens edges", () => {
    const { picture, background, removed } = cutout(scene());
    expect(background).toBe("#ff00ff");
    expect(at(picture, 0, 0)[3]).toBe(0);
    expect(at(picture, 10, 15)).toEqual([...BLUE, 255]);
    // The ring's hole is the background color but the edge doesn't reach it.
    expect(at(picture, 30, 15)).toEqual([...MAGENTA, 255]);
    // A half-covered edge pixel: partly transparent, its magenta tint taken out.
    const edge = at(picture, 17, 15);
    expect(edge[3]).toBeGreaterThan(60);
    expect(edge[3]).toBeLessThan(200);
    expect(Math.abs(edge[0]! - BLUE[0]!)).toBeLessThan(40);
    expect(Math.abs(edge[2]! - BLUE[2]!)).toBeLessThan(40);
    expect(removed).toBeGreaterThan(0.6);
  });

  test("--all takes enclosed holes too; --trim crops to what is left", () => {
    expect(at(cutout(scene(), { all: true }).picture, 30, 15)[3]).toBe(0);
    const trimmed = cutout(scene(), { trim: true }).picture;
    expect([trimmed.width, trimmed.height]).toEqual([35, 15]);
    // A sprite already cut out is only cropped (H1 in M8: agents asked for this).
    const again = cutout(cutout(scene()).picture, { trim: true });
    expect(again).toMatchObject({ trimmedOnly: true, removed: 0, picture: { width: 35, height: 15 } });
    expect(() => cutout(cutout(scene()).picture)).toThrow("already transparent");
  });

  test("--max-size scales down to the longer side, never up, without a magenta fringe", () => {
    const small = cutout(scene(), { all: true, trim: true, maxSize: 14 }).picture;
    expect([small.width, small.height]).toEqual([14, 6]);
    // Transparent pixels don't tint what they are averaged with: the visible ones stay blue.
    for (let pixel = 0; pixel < small.width * small.height; pixel++)
      if (small.data[pixel * 4 + 3]! > 100) expect(small.data[pixel * 4]!).toBeLessThan(90);
    expect(cutout(scene(), { trim: true, maxSize: 400 }).picture).toMatchObject({ width: 35, height: 15 });
  });

  test("a picture without a flat background is refused", () => {
    const noisy = scene();
    for (let pixel = 0; pixel < noisy.width * noisy.height; pixel++) noisy.data.set([(pixel * 37) % 256, (pixel * 91) % 256, (pixel * 13) % 256], pixel * 4);
    expect(() => cutout(noisy)).toThrow("not one color");
  });
});

describe("omg image cutout", () => {
  let home: string;
  let game: string;
  let engine: RunningEngine;
  const client = () => new EngineClient({ url: engine.url, token: engine.token, cwd: game });

  beforeEach(async () => {
    home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-image-")));
    game = path.join(home, "game");
    mkdirSync(path.join(game, "art"), { recursive: true });
    writeFileSync(path.join(game, "ohmygame.json"), "{}");
    engine = await startEngine({ home, modules: [imageModule()] });
  });

  afterEach(async () => {
    await engine.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 20 });
  });

  test("writes a PNG next to the picture, reads JPEG too, and stays in the project", async () => {
    await writePicture(path.join(game, "art", "ship.png"), scene());
    const result = await client().run("image_cutout", { file: "art/ship.png" });
    expect(result.text).toMatch(/^Removed the #ff00ff background \(\d+% of the picture\): art\/ship-cutout\.png, 40×30\.$/);
    expect(at(await readPicture(path.join(game, "art", "ship-cutout.png")), 0, 0)[3]).toBe(0);

    const { width, height, data } = scene();
    writeFileSync(path.join(game, "art", "rock.jpg"), jpeg.encode({ width, height, data: Buffer.from(data) }, 95).data);
    const fromJpeg = await client().run("image_cutout", { file: "art/rock.jpg", out: "sprites/rock.png", trim: true });
    expect(fromJpeg.files).toEqual([path.join(game, "sprites", "rock.png")]);

    await expect(client().run("image_cutout", { file: "art/ship.png", out: "../outside.png" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
  });

  test("region tools save new project files and reject a mismatched selection or a picture outside the project", async () => {
    const file = "art/ship.png";
    await writePicture(path.join(game, file), scene());
    const before = readFileSync(path.join(game, file));
    const region = { width: 40, height: 30, strokes: [{ tool: "rect", size: 1, points: [1, 6, 20, 24] }] };
    const saved = await client().run("image_layers", { file, region });
    expect(saved.files).toEqual(["ship-layer-1.png", "ship-background.png"].map((name) => path.join(game, "art", name)));
    const split = await client().run("image_layers", { file });
    expect(split.files?.map((name) => path.basename(name))).toEqual(["ship-layer-1 2.png", "ship-layer-2.png", "ship-background 2.png"]);
    const erased = await client().run("image_erase", { file, region });
    expect(at(await readPicture(erased.files![0]!), 10, 15)).toEqual([...MAGENTA, 255]);
    await expect(client().run("image_erase", { file, region: { ...region, height: 28 } })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    const oversized = Buffer.from(before);
    oversized.writeUInt32BE(10_000_000, 16);
    writeFileSync(path.join(game, "large.png"), oversized);
    await expect(client().run("image_layers", { file: "large.png" })).rejects.toMatchObject({ body: { code: "invalid_input", message: expect.stringContaining("pixel limit") } });
    await writePicture(path.join(home, "outside.png"), scene());
    await expect(client().run("image_layers", { file: "../outside.png" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    expect(readFileSync(path.join(game, file))).toEqual(before);
  });

  test("crops a part, and cuts a sheet into numbered pieces beside it, the original as it was", async () => {
    await writePicture(path.join(game, "art", "ship.png"), scene());
    const before = readFileSync(path.join(game, "art", "ship.png"));
    const crop = await client().run("image_crop", { file: "art/ship.png", left: 3, top: 8, width: 20, height: 14 });
    expect(crop.text).toBe("Cropped to 20×14: art/ship-crop.png.");
    const part = await readPicture(path.join(game, "art", "ship-crop.png"));
    expect([part.width, part.height, at(part, 7, 7), at(part, 0, 0)]).toEqual([20, 14, at(scene(), 10, 15), at(scene(), 3, 8)]);
    // Again: a new name, not over the first.
    expect((await client().run("image_crop", { file: "art/ship.png", left: 0, top: 0, width: 5, height: 5 })).text).toBe("Cropped to 5×5: art/ship-crop 2.png.");
    await expect(client().run("image_crop", { file: "art/ship.png", left: 30, top: 0, width: 20, height: 5 })).rejects.toMatchObject({ body: { code: "invalid_input", message: "The area 20×5 at 30,0 isn't inside the 40×30 picture." } });

    const grid = await client().run("image_grid", { file: "art/ship.png", columns: 3, rows: 2 });
    expect(grid.text).toBe("Cut into 6 pieces of 13×15: art/ship-1.png to art/ship-6.png.");
    // Leftover pixels go to the last column: 13, 13 and 14 wide.
    const last = await readPicture(path.join(game, "art", "ship-6.png"));
    expect([last.width, last.height, at(last, 4, 0)]).toEqual([14, 15, at(scene(), 30, 15)]);
    expect(readFileSync(path.join(game, "art", "ship.png"))).toEqual(before);
    await expect(client().run("image_grid", { file: "art/ship.png", columns: 10, rows: 10 })).rejects.toMatchObject({ body: { code: "invalid_input" } });
  });
});

describe("picture regions", () => {
  test("paints in order using source coordinates and rejects invalid or empty regions", () => {
    const source = scene();
    const draw = (tool: "brush" | "erase" | "rect", points: number[], size = 1) => ({ tool, size, points });
    const select = (...strokes: ReturnType<typeof draw>[]) => regionMask(source, { width: 40, height: 30, strokes });
    const mask = select(draw("rect", [1, 1, 4, 4]), draw("erase", [2, 2]), draw("brush", [39, 29]));
    expect(mask.filter(Boolean)).toHaveLength(9);
    expect([mask[41], mask[82], mask[44], mask[1199]]).toEqual([255, 0, 0, 255]);
    expect(select(draw("brush", [1, 1, 6, 6, 11, 1], 3))).toEqual(select(draw("brush", [11, 1, 6, 6, 1, 1], 3)));
    expect(select(draw("brush", [1, 1, 6, 6])).filter(Boolean)).toHaveLength(6);
    for (const stroke of [draw("brush", [0, 1, 2]), draw("rect", [0, 0, 40, 30]), draw("rect", [1, 2, 41, 9]), draw("brush", [40, 1]), draw("erase", [8, 8])]) {
      expect(() => select(stroke)).toThrow();
    }
  });

  test("a differently sized model output maps back to the original and cannot change unselected pixels", () => {
    const source = scene();
    const mask = new Uint8Array(40 * 30);
    mask[0] = mask[1199] = 255;
    const drawn = { width: 2, height: 1, data: Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8) };
    const result = applyRepaint(source, mask, drawn);
    expect(at(result, 0, 0)).toEqual([1, 2, 3, 4]);
    expect(at(result, 39, 29)).toEqual([5, 6, 7, 8]);
    expect(result.data.subarray(4, -4)).toEqual(source.data.subarray(4, -4));
  });

  test("erasing restores a gradient across a selection and leaves everything else alone", () => {
    const source = scene();
    const mask = new Uint8Array(source.width * source.height);
    for (let y = 0; y < source.height; y++)
      for (let x = 0; x < source.width; x++) {
        const pixel = y * source.width + x;
        source.data.set([x * 5, y * 7, x + y, 255], pixel * 4);
        if (x === 10 || y === 20) mask[pixel] = 255;
      }
    const expected = source.data.slice();
    for (let p = 0; p < mask.length; p++) if (mask[p]) source.data.set([...MAGENTA, 255], p * 4);
    expect(eraseRegion(source, mask).data).toEqual(expected);
    expect(at(source, 10, 20)).toEqual([...MAGENTA, 255]);
    expect(() => eraseRegion(source, mask.fill(0))).toThrow(/select/i);
    expect(() => eraseRegion(source, mask.fill(255))).toThrow(/outside/i);
  });

  test("a transparent neighbor affects opacity without tinting the fill", () => {
    const source = { width: 3, height: 1, data: Uint8Array.of(...BLUE, 255, ...MAGENTA, 255, 255, 255, 255, 0) };
    const layers = splitLayers(source, Uint8Array.of(0, 255, 0));
    expect(layers).toHaveLength(2);
    expect(at(layers[0]!, 1, 0)).toEqual([...MAGENTA, 255]);
    expect(at(layers[0]!, 0, 0)[3]).toBe(0);
    expect(at(layers[1]!, 1, 0)).toEqual([...BLUE, 128]);
    expect(at(layers[1]!, 2, 0)).toEqual([255, 255, 255, 0]);
    expect(() => splitLayers(source, Uint8Array.of(0, 0, 255))).toThrow(/visible/);
  });

  test("splitting a sheet keeps its disconnected sprites aligned and fills the background", () => {
    for (const source of [scene(), cutout(scene()).picture]) {
      const layers = splitLayers(source);
      expect(layers).toHaveLength(3);
      for (const layer of layers) expect([layer.width, layer.height]).toEqual([40, 30]);
      expect(at(layers[0]!, 10, 15)).toEqual([...BLUE, 255]);
      expect(at(layers[0]!, 17, 15)[3]).toBeLessThan(200);
      expect(at(layers[0]!, 25, 15)[3]).toBe(0);
      expect(at(layers[1]!, 25, 15)).toEqual([...BLUE, 255]);
      expect(at(layers[1]!, 10, 15)[3]).toBe(0);
      expect(at(layers[2]!, 10, 15)[3]).toEqual(at(source, 0, 0)[3]);
      expect(at(layers[2]!, 25, 15)[3]).toEqual(at(source, 0, 0)[3]);
    }
  });

  test("automatic layers ignore isolated flecks and leave no antialiased outlines on a flat backdrop", () => {
    const source = { width: 384, height: 214, data: new Uint8Array(384 * 214 * 4) };
    const navy = [24, 36, 63, 255];
    for (let p = 0; p < source.data.length; p += 4) source.data.set(navy, p);
    for (let y = 40; y < 140; y++) {
      for (let x = 25; x < 95; x++) source.data.set([220, 70, 30, 255], (y * source.width + x) * 4);
      source.data.set([51, 42, 57, 255], (y * source.width + 95) * 4);
    }
    // A darker join to a smaller part of the sprite still counts as a connection.
    for (let x = 96; x < 105; x++) source.data.set([49, 44, 63, 255], (80 * source.width + x) * 4);
    for (let x = 105; x < 125; x++) source.data.set([...BLUE, 255], (80 * source.width + x) * 4);
    source.data.set([...MAGENTA, 255], 180 * 4);
    const layers = splitLayers(source);
    expect(layers).toHaveLength(2);
    expect(at(layers[1]!, 180, 0)).toEqual([...MAGENTA, 255]);
    expect(at(layers[1]!, 95, 80)).toEqual(navy);
    expect(at(layers[1]!, 90, 80)).toEqual(navy);
  });

  test("automatic splitting asks for a selection instead of producing empty or excessive layers", () => {
    const source = scene();
    for (let p = 0; p < source.width * source.height; p++) source.data[p * 4] = (p * 37) % 256;
    expect(() => splitLayers(source)).toThrow(/selection/i);
    source.data.fill(0);
    expect(() => splitLayers(source)).toThrow(/selection/i);
    for (let pixel = 0; pixel < source.width * source.height; pixel += 3) source.data.set([...BLUE, 255], pixel * 4);
    expect(() => splitLayers(source)).toThrow(/selection/i);
  });
});
