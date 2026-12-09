// `node scripts/setup.ts [--package dir] [--out dir]`: OhMyGame's Windows installer (apps/setup), from a package that
// `bun run package --desktop` made (dist/omg-win32-x64 by default), as <out>/OhMyGame-<version>-win-x64-setup.exe,
// with its .sha256: what the Release offers Windows, and what `omg update` runs to update an install it made.
// The installer is apps/setup's program with the package after it: a tar, compressed with zstd, then what the
// program reads about it (apps/setup/src/payload.rs).
//
// `node scripts/setup.ts --icon` draws apps/setup/setup.ico, the black OhMyGame icon (apps/web/src/brand), again.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import zlib from "node:zlib";
import { TAR } from "../packages/engine/src/core/process.ts";
import { setupName } from "../packages/engine/src/update/module.ts";

const repo = path.resolve(import.meta.dirname, "..");
const setup = path.join(repo, "apps/setup");
const { values } = parseArgs({ options: { package: { type: "string" }, out: { type: "string" }, icon: { type: "boolean" } } });

function run(command: string, args: string[], cwd = repo): void {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (${result.status ?? result.signal})`);
}

if (values.icon) {
  await drawIcon();
  process.exit(0);
}

const pkg = path.resolve(values.package ?? path.join(repo, "dist/omg-win32-x64"));
const out = path.resolve(values.out ?? path.join(repo, "dist"));
if (!existsSync(path.join(pkg, "bin/omg-desktop.exe"))) throw new Error(`${pkg} isn't a package with the desktop app: run \`bun run package --desktop\` first`);
const version = readFileSync(path.join(pkg, "lib/omg/VERSION"), "utf8").trim();
mkdirSync(out, { recursive: true });

process.stderr.write("Building the installer\n");
run("cargo", ["build", "--release", "--locked", "--manifest-path", path.join(setup, "Cargo.toml")]);
const program = path.join(setup, "target/release/ohmygame-setup.exe");

process.stderr.write("Packing the package\n");
const temp = mkdtempSync(path.join(os.tmpdir(), "omg-setup-"));
try {
  const tar = path.join(temp, "package.tar");
  run(TAR, ["-cf", tar, "-C", pkg, "."]);
  const compressed = path.join(temp, "package.tar.zst");
  await pipeline(
    createReadStream(tar),
    zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_compressionLevel]: 19, [zlib.constants.ZSTD_c_nbWorkers]: os.availableParallelism() } }),
    createWriteStream(compressed),
  );
  const meta = Buffer.from(JSON.stringify({ version, size: await sizeOf(pkg) }));
  const trailer = Buffer.alloc(20);
  trailer.writeUInt32LE(meta.length, 0);
  trailer.writeBigUInt64LE(BigInt(statSync(compressed).size), 4);
  trailer.write("OMGSETUP", 12, "ascii");

  const installer = path.join(out, setupName(version));
  const file = createWriteStream(installer);
  await pipeline(createReadStream(program), file, { end: false });
  await pipeline(createReadStream(compressed), file, { end: false });
  file.end(Buffer.concat([meta, trailer]));
  await new Promise<void>((resolve) => file.on("close", () => resolve()));
  writeFileSync(`${installer}.sha256`, `${createHash("sha256").update(readFileSync(installer)).digest("hex")}  ${path.basename(installer)}\n`);
  process.stdout.write(`${installer}  ${(statSync(installer).size / 1024 / 1024).toFixed(1)} MB\n`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}

async function sizeOf(dir: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) total += (await stat(path.join(entry.parentPath, entry.name))).size;
  }
  return total;
}

/** setup.ico: the icon from brand-logo.tsx at Windows' sizes, each a PNG (as Windows reads them since Vista). */
async function drawIcon(): Promise<void> {
  const { launchBrowser } = await import("../packages/engine/src/index.ts");
  const page = readFileSync(path.join(setup, "ui/index.html"), "utf8");
  const svg = /<svg viewBox="0 0 280 280">[\s\S]*?<\/svg>/.exec(page)![0];
  const browser = await launchBrowser();
  const images: Buffer[] = [];
  const sizes = [16, 20, 24, 32, 40, 48, 64, 256];
  try {
    for (const size of sizes) {
      const tab = await browser.newPage({ viewport: { width: size, height: size } });
      await tab.setContent(`<style>html,body{margin:0;background:transparent}svg{width:${size}px;height:${size}px;display:block}</style>${svg}`);
      images.push(await tab.screenshot({ omitBackground: true }));
      await tab.close();
    }
  } finally {
    await browser.close();
  }
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach((image, index) => {
    const entry = 6 + 16 * index;
    header.writeUInt8(sizes[index]! % 256, entry);
    header.writeUInt8(sizes[index]! % 256, entry + 1);
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(image.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += image.length;
  });
  writeFileSync(path.join(setup, "setup.ico"), Buffer.concat([header, ...images]));
}
