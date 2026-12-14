// Image tools that run on this computer (packages/engine/src/image/).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import jpeg from "../packages/engine/node_modules/jpeg-js/index.js";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { EngineClient } from "../packages/client/src/index.ts";
import { cutout, imageModule, readPicture, startEngine, writePicture, type Picture, type RunningEngine } from "../packages/engine/src/index.ts";
import { decodePicture } from "../packages/engine/src/image/cutout.ts";
import { linkIfAllowed } from "./fakes.ts";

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

  test("confines input and output paths inside the project (including symlinks), enforces .png on crop --out, and rejects corrupt/oversized images cleanly", async () => {
    await writePicture(path.join(game, "art", "ship.png"), scene());
    const outsideDir = path.join(home, "outside");
    mkdirSync(outsideDir, { recursive: true });
    const outsidePng = path.join(outsideDir, "secret.png");
    await writePicture(outsidePng, scene());

    // Input outside project is refused for cutout, crop, and grid.
    await expect(client().run("image_cutout", { file: "../outside/secret.png" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    await expect(client().run("image_crop", { file: "../outside/secret.png", left: 0, top: 0, width: 5, height: 5 })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    await expect(client().run("image_grid", { file: "../outside/secret.png", columns: 2, rows: 2 })).rejects.toMatchObject({ body: { code: "invalid_input" } });

    // image_crop --out normalizes non-.png extensions to .png.
    const cropped = await client().run("image_crop", { file: "art/ship.png", left: 0, top: 0, width: 10, height: 10, out: "art/part.jpg" });
    expect(cropped.files).toEqual([path.join(game, "art", "part.png")]);
    expect(cropped.text).toBe("Cropped to 10×10: art/part.png, saved as PNG.");
    expect(existsSync(path.join(game, "art", "part.jpg"))).toBe(false);
    expect((await readPicture(path.join(game, "art", "part.png"))).width).toBe(10);

    // Symlink escape on input file, output directory, and output target are refused.
    if (linkIfAllowed(outsidePng, path.join(game, "art", "escaped.png"))) {
      await expect(client().run("image_cutout", { file: "art/escaped.png" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
      await expect(client().run("image_crop", { file: "art/escaped.png", left: 0, top: 0, width: 5, height: 5 })).rejects.toMatchObject({ body: { code: "invalid_input" } });
      await expect(client().run("image_grid", { file: "art/escaped.png", columns: 2, rows: 2 })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    }
    if (linkIfAllowed(outsideDir, path.join(game, "art", "outlink"))) {
      await expect(client().run("image_cutout", { file: "art/ship.png", out: "art/outlink/leak.png" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
      await expect(client().run("image_crop", { file: "art/ship.png", left: 0, top: 0, width: 5, height: 5, out: "art/outlink/leak.png" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    }
    if (linkIfAllowed(outsidePng, path.join(game, "art", "targetlink.png"))) {
      await expect(client().run("image_crop", { file: "art/ship.png", left: 0, top: 0, width: 5, height: 5, out: "art/targetlink.png" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    }

    // A symlinked working directory (such as macOS /var -> /private/var) still resolves project inputs and outputs cleanly.
    const symlinkCwd = path.join(home, "game-link");
    if (linkIfAllowed(game, symlinkCwd)) {
      const symClient = new EngineClient({ url: engine.url, token: engine.token, cwd: symlinkCwd });
      const symCutout = await symClient.run("image_cutout", { file: "art/ship.png", out: "art/sym-cutout.png" });
      expect(symCutout.files).toEqual([path.join(game, "art", "sym-cutout.png")]);
      const symCrop = await symClient.run("image_crop", { file: "art/ship.png", left: 0, top: 0, width: 8, height: 8, out: "art/sym-crop.png" });
      expect(symCrop.files).toEqual([path.join(game, "art", "sym-crop.png")]);
    }

    // Corrupt PNG, corrupt JPEG, and oversized PNG IHDR dimensions fail cleanly with invalid_input.
    const badPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x00, 0x10, 0xff]);
    const bombPng = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bombPng, 0);
    bombPng.writeUInt32BE(13, 8);
    bombPng.write("IHDR", 12, "ascii");
    bombPng.writeUInt32BE(20_000, 16);
    bombPng.writeUInt32BE(20_000, 20);
    const badJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01]);
    expect(() => decodePicture(badPng, "bad.png")).toThrow("corrupt PNG");
    expect(() => decodePicture(bombPng, "bomb.png")).toThrow("unsupported dimensions");
    expect(() => decodePicture(badJpeg, "bad.jpg")).toThrow("corrupt JPEG");
    writeFileSync(path.join(game, "art", "corrupt.png"), badPng);
    await expect(client().run("image_cutout", { file: "art/corrupt.png" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
  });
});
