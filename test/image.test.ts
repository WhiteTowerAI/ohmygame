// Image tools that run on this computer (packages/engine/src/image/).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import jpeg from "../packages/engine/node_modules/jpeg-js/index.js";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { EngineClient } from "../packages/client/src/index.ts";
import { imageModule, readPicture, startEngine, writePicture, type Picture, type RunningEngine } from "../packages/engine/src/index.ts";
import { decodePicture } from "../packages/engine/src/image/picture.ts";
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

describe("omg image", () => {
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

  test("reads JPEG too and stays in the project", async () => {
    await writePicture(path.join(game, "art", "ship.png"), scene());
    const { width, height, data } = scene();
    writeFileSync(path.join(game, "art", "rock.jpg"), jpeg.encode({ width, height, data: Buffer.from(data) }, 95).data);
    const fromJpeg = await client().run("image_crop", { file: "art/rock.jpg", left: 2, top: 3, width: 12, height: 10, out: "sprites/rock.png" });
    expect(fromJpeg.files).toEqual([path.join(game, "sprites", "rock.png")]);
    expect((await readPicture(path.join(game, "sprites", "rock.png"))).width).toBe(12);

    await expect(client().run("image_crop", { file: "art/ship.png", left: 0, top: 0, width: 5, height: 5, out: "../outside.png" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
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

    // Input outside project is refused for crop and grid.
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
      await expect(client().run("image_crop", { file: "art/escaped.png", left: 0, top: 0, width: 5, height: 5 })).rejects.toMatchObject({ body: { code: "invalid_input" } });
      await expect(client().run("image_grid", { file: "art/escaped.png", columns: 2, rows: 2 })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    }
    if (linkIfAllowed(outsideDir, path.join(game, "art", "outlink"))) {
      await expect(client().run("image_crop", { file: "art/ship.png", left: 0, top: 0, width: 5, height: 5, out: "art/outlink/leak.png" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    }
    if (linkIfAllowed(outsidePng, path.join(game, "art", "targetlink.png"))) {
      await expect(client().run("image_crop", { file: "art/ship.png", left: 0, top: 0, width: 5, height: 5, out: "art/targetlink.png" })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    }

    // A symlinked working directory (such as macOS /var -> /private/var) still resolves project inputs and outputs cleanly.
    const symlinkCwd = path.join(home, "game-link");
    if (linkIfAllowed(game, symlinkCwd)) {
      const symClient = new EngineClient({ url: engine.url, token: engine.token, cwd: symlinkCwd });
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
    await expect(client().run("image_crop", { file: "art/corrupt.png", left: 0, top: 0, width: 4, height: 4 })).rejects.toMatchObject({ body: { code: "invalid_input" } });
  });
});
