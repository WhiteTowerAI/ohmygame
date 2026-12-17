// A stand-in for the Tiled 1.12 command line, for the Tiled plugin's tests:
//   --version                      prints a version
//   --export-map json [--embed-tilesets] [--resolve-types-and-properties] <in.tmx> <out.json>
//                                  writes a 10×8 map of 16×16 tiles with a "ground" tile layer and a "spawns" object
//                                  layer, its tileset "tiles" using tiles.png; without --embed-tilesets the tileset
//                                  stays a separate tiles.tsx, as Tiled leaves it. A map that isn't there fails as Tiled does.
// FAKE_TILED_LOG names a file each call appends its arguments to.
import { appendFileSync, existsSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
if (process.env.FAKE_TILED_LOG) appendFileSync(process.env.FAKE_TILED_LOG, `${args.join(" ")}\n`);

if (args.includes("--version")) {
  console.log("Tiled 1.12.2");
} else if (args.includes("--export-map")) {
  const [source, target] = args.filter((arg) => !arg.startsWith("--") && arg !== "json").slice(-2);
  if (!source || !existsSync(source)) {
    console.error(`Failed to load source map.`);
    process.exit(1);
  }
  const tileset = args.includes("--embed-tilesets")
    ? { firstgid: 1, name: "tiles", image: "tiles.png", imagewidth: 64, imageheight: 16, tilewidth: 16, tileheight: 16, tilecount: 4, columns: 4, margin: 0, spacing: 0 }
    : { firstgid: 1, source: "tiles.tsx" };
  const map = {
    type: "map", version: "1.10", tiledversion: "1.12.2", orientation: "orthogonal", renderorder: "right-down", width: 10, height: 8, tilewidth: 16, tileheight: 16, infinite: false,
    layers: [
      { id: 1, name: "ground", type: "tilelayer", width: 10, height: 8, x: 0, y: 0, opacity: 1, visible: true, data: Array.from({ length: 80 }, (_, index) => (index >= 70 ? 2 : 0)) },
      { id: 2, name: "spawns", type: "objectgroup", draworder: "topdown", objects: [{ id: 1, name: "player", type: "spawn", x: 24, y: 88, width: 16, height: 16 }] },
    ],
    tilesets: [tileset],
  };
  writeFileSync(target!, JSON.stringify(map));
} else if (process.env.FAKE_TILED_LOG) {
  writeFileSync(`${process.env.FAKE_TILED_LOG}.opened`, args[0] ?? "");
}
