// A stand-in for the Aseprite 1.3 command line, for the Aseprite plugin's tests (output and JSON as Aseprite 1.3.9
// writes them):
//   --version                                      prints a version
//   --batch <file> [--scale n] --sheet <png> --data <json> --format json-hash --filename-format {frame}
//          --sheet-type packed|rows --list-tags --list-slices [--trim]
//                                                  writes a sheet of 4 frames of 16×16 (×n) and its JSON, with the tags
//                                                  idle 0–1 and run 2–3; a file that isn't there fails as Aseprite does
//                                                  (a message, exit 0); FAKE_ASEPRITE_BAD_TAG adds a tag past the frames
//   --batch [file] [--script-param k=v] --script <lua>   prints "ran <lua> with <file> k=v"
// FAKE_ASEPRITE_LOG names a file each call appends its arguments to.
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";

const args = process.argv.slice(2);
if (process.env.FAKE_ASEPRITE_LOG) appendFileSync(process.env.FAKE_ASEPRITE_LOG, `${args.join(" ")}\n`);
const after = (flag: string) => args[args.indexOf(flag) + 1]!;

/** A transparent PNG of this size: enough for anything reading its header. */
function png(width: number, height: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes: Buffer) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const rows = Buffer.alloc((width * 4 + 1) * height);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

if (args.includes("--version")) {
  console.log("Aseprite 1.3.9.2-fake");
} else if (args.includes("--script")) {
  const file = args.find((arg, index) => /\.(aseprite|ase)$/.test(arg) && args[index - 1] !== "--script-param");
  const params = args.flatMap((arg, index) => (args[index - 1] === "--script-param" ? [arg] : []));
  console.log(`ran ${after("--script")} with ${file ?? "nothing"}${params.length ? ` ${params.join(" ")}` : ""}`);
} else if (args.includes("--sheet")) {
  const file = args[1]!;
  if (!existsSync(file)) {
    console.log(`Error loading file "${file}"`);
    process.exit(0);
  }
  const scale = args.includes("--scale") ? Number(after("--scale")) : 1;
  const size = 16 * scale;
  const rows = after("--sheet-type") === "rows";
  const frames = Object.fromEntries(
    [0, 1, 2, 3].map((index) => [
      String(index),
      { frame: rows ? { x: index * size, y: 0, w: size, h: size } : { x: (index % 2) * size, y: Math.floor(index / 2) * size, w: size, h: size }, rotated: false, trimmed: false, spriteSourceSize: { x: 0, y: 0, w: size, h: size }, sourceSize: { w: size, h: size }, duration: 100 },
    ]),
  );
  const frameTags = [
    { name: "idle", from: 0, to: 1, direction: "forward", color: "#000000ff" },
    { name: "run", from: 2, to: 3, direction: "pingpong", color: "#000000ff" },
    ...(process.env.FAKE_ASEPRITE_BAD_TAG ? [{ name: "jump", from: 4, to: 6, direction: "forward", color: "#000000ff" }] : []),
  ];
  writeFileSync(after("--sheet"), png(rows ? size * 4 : size * 2, rows ? size : size * 2));
  writeFileSync(after("--data"), JSON.stringify({ frames, meta: { app: "https://www.aseprite.org/", version: "1.3.9.2-fake", image: path.basename(after("--sheet")), format: "RGBA8888", size: { w: rows ? size * 4 : size * 2, h: rows ? size : size * 2 }, scale: "1", frameTags, layers: [], slices: [{ name: "hitbox", color: "#0000ffff", keys: [] }] } }, null, 1));
} else if (args.length === 0 || /\.(aseprite|ase)$/.test(args[0] ?? "")) {
  if (process.env.FAKE_ASEPRITE_LOG) writeFileSync(path.join(path.dirname(process.env.FAKE_ASEPRITE_LOG), "aseprite-opened"), args[0] ?? "");
}
