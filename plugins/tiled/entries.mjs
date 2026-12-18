// The Tiled plugin's entries. Tiled is started by the engine (`host.run`, the "tiled" program in omg-plugin.json),
// in the project's folder. Maps in Tiled's JSON (.tmj) need nothing: Tiled saves them and games load them. Maps in
// Tiled's XML (.tmx) are exported to JSON with their tilesets embedded, which is what Phaser needs, and checked.
import path from "node:path";

const MISSING = "Tiled isn't on this computer. Get it from mapeditor.org (on a Mac, into Applications). Maps saved as JSON (.tmj) don't need it: games load them as they are.";

/** A file in the project: relative, forward slashes, not out of it. */
function inProject(file, what) {
  const clean = String(file).replace(/\\/g, "/").replace(/^\.\//, "");
  if (!clean || path.posix.isAbsolute(clean) || /^[A-Za-z]:/.test(clean) || clean.split("/").includes("..")) throw new Error(`${what} must be a path inside the project, like maps/level.tmx; got ${file}.`);
  return clean;
}

const text = (bytes) => new TextDecoder().decode(bytes);

/** What a game can't load from this map, and what it has. */
async function check(host, file) {
  const map = JSON.parse(text(await host.read(file)));
  const wrong = [];
  if (map.infinite) wrong.push("it's an infinite map, which Phaser can't load: in Tiled, Map › Map Properties, untick Infinite");
  if (map.orientation && !["orthogonal", "isometric", "staggered", "hexagonal"].includes(map.orientation)) wrong.push(`its orientation is ${map.orientation}`);
  const folder = path.posix.dirname(file);
  for (const tileset of map.tilesets ?? []) {
    if (tileset.source) {
      wrong.push(`the tileset ${tileset.source} is a separate file, which Phaser can't load: export with tilesets embedded (the default here)`);
      continue;
    }
    const images = tileset.image ? [tileset.image] : (tileset.tiles ?? []).map((tile) => tile.image).filter(Boolean);
    for (const image of images) {
      const where = path.posix.normalize(path.posix.join(folder, image));
      if (where.startsWith("../")) wrong.push(`the tileset ${tileset.name} uses ${image}, outside the project`);
      else await host.read(where).catch(() => wrong.push(`the tileset ${tileset.name} uses ${where}, which isn't there`));
    }
  }
  const layers = [];
  const walk = (list) => {
    for (const layer of list ?? []) {
      if (layer.type === "group") walk(layer.layers);
      else {
        const count = (layer.objects ?? []).length;
        layers.push(layer.type === "objectgroup" ? `${layer.name} (${count} object${count === 1 ? "" : "s"})` : `${layer.name} (${layer.type === "tilelayer" ? "tiles" : layer.type})`);
      }
    }
  };
  walk(map.layers);
  return { map, wrong, layers };
}

export default [
  {
    name: "status",
    summary: "Say which Tiled this plugin uses",
    risk: "read",
    async run(_input, host) {
      const executable = await host.which("tiled");
      if (!executable) return { text: MISSING, data: { found: false } };
      const { exitCode, output } = await host.run("tiled", ["--version"], { timeoutMs: 30_000 });
      if (exitCode !== 0) throw new Error(`Tiled (${executable}) failed to start (exit ${exitCode}):\n${output.trim().slice(-1000)}`);
      const version = output.trim().split("\n").at(-1) ?? "";
      return { text: `${version}: ${executable}`, data: { found: true, executable, version } };
    },
  },
  {
    name: "export",
    summary: "Export a Tiled map (.tmx) to the JSON games load, tilesets embedded, and check it",
    description:
      "Runs `tiled --export-map json --embed-tilesets --resolve-types-and-properties` on the map and writes <to>/<name>.json (next to the map, with its name, by default; replaced), then checks what Phaser needs: a finite map, tilesets in the file, tileset images there. Phaser: this.load.tilemapTiledJSON(key, json). A .tmj (or .json) map is checked only: it is already what games load. Export again after each change to the .tmx.",
    risk: "write",
    scope: "project",
    positional: ["file"],
    input: {
      type: "object",
      required: ["file"],
      properties: {
        file: { type: "string", minLength: 1, description: "The map, in the project: .tmx, or .tmj to check" },
        to: { type: "string", minLength: 1, description: "The folder for the JSON, in the project; the map's own by default" },
        name: { type: "string", pattern: "^[A-Za-z0-9._-]+$", description: "The JSON's name without extension; the map's by default" },
      },
    },
    async run(input, host) {
      const file = inProject(input.file, "The map");
      if (!/\.(tmx|tmj|json)$/i.test(file)) throw new Error(`${file} isn't a Tiled map (.tmx or .tmj).`);
      await host.read(file).catch(() => {
        throw new Error(`There is no ${file} in this project.`);
      });
      let out = file;
      if (/\.tmx$/i.test(file)) {
        if (!(await host.which("tiled"))) throw new Error("Tiled isn't on this computer, and a .tmx map needs it to become JSON. Get it from mapeditor.org (on a Mac, into Applications), or save the map as JSON in Tiled (.tmj), which games load as it is.");
        const to = input.to ? inProject(input.to, "--to") : path.posix.dirname(file);
        out = `${to === "." ? "" : `${to}/`}${input.name ?? path.posix.basename(file).replace(/\.tmx$/i, "")}.json`;
        // Tiled doesn't make the folder; it replaces this.
        await host.write(out, "{}");
        host.progress(`Exporting ${file}`);
        const { exitCode, output } = await host.run("tiled", ["--export-map", "json", "--embed-tilesets", "--resolve-types-and-properties", file, out], { timeoutMs: 120_000 });
        if (exitCode !== 0) throw new Error(`Tiled couldn't export ${file} (exit ${exitCode}):\n${output.trim().slice(-2000)}`);
      }
      const { map, wrong, layers } = await check(host, out);
      if (wrong.length) throw new Error(`${out} won't load in Phaser as it is:\n${wrong.join("\n")}`);
      const head = out === file ? `${file} is ready for Phaser:` : `Exported ${file} to ${out}:`;
      return {
        text: `${head} ${map.width}×${map.height} tiles of ${map.tilewidth}×${map.tileheight}; layers: ${layers.join(", ") || "none"}; tilesets: ${(map.tilesets ?? []).map((tileset) => tileset.name).join(", ") || "none"}.`,
        data: { file: out, width: map.width, height: map.height, tileWidth: map.tilewidth, tileHeight: map.tileheight, layers, tilesets: (map.tilesets ?? []).map((tileset) => tileset.name) },
        ...(out === file ? {} : { files: [path.join(host.project, out)] }),
      };
    },
  },
  {
    name: "open",
    summary: "Open a map in Tiled, for the person",
    risk: "write",
    scope: "project",
    positional: ["file"],
    input: { type: "object", properties: { file: { type: "string", minLength: 1, description: "The map to open; Tiled alone without one" } } },
    async run(input, host) {
      if (!(await host.which("tiled"))) throw new Error(MISSING);
      const file = input.file ? inProject(input.file, "The map") : undefined;
      await host.run("tiled", file ? [file] : [], { background: true });
      return file ? `Opened ${file} in Tiled.` : "Opened Tiled.";
    },
  },
];
